/**
 * dsh-native-billion-context — model-driven context folding for the DeepSeek
 * Harness, delivered as a native `CompactionEngine` backend.
 *
 * The model decides when and what to compress:
 *  - `compress` durably replaces a consumed surface span with the model-written
 *    summary; there is no second summarization call;
 *  - originals stay in the append-only session log, so `decompress`,
 *    `search_context`, replay, resume, and fork work;
 *  - refs are surface seqs carried by the nudge's range table; the host request
 *    is never rewritten in place;
 *  - pressure policy only nudges. The one automatic action is a single
 *    provider-confirmed context-overflow recovery.
 *
 * Mount it where a compaction backend is expected:
 *
 * ```yaml
 * - id: compaction-billion-context
 *   name: dsh-native-billion-context
 *   config:
 *     modelContextLimit: 200000
 * ```
 *
 * The package registers `ctx.compaction` and the four model tools when the
 * hosting composition provides `ctx.tools`.
 * @module dsh-native-billion-context
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  CompactionEngine,
  ManualCompactionError,
  type CompactionAgentContext,
  type CompactionResult,
  type CompactionTrigger,
  type ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import { createCore, setDocCacheCap, type CompressionCore } from 'acp-kernel'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { DEFAULT_SESSION_CACHE_LIMIT, LruMap } from './lru.ts'
import { AcpStateStore } from './state.ts'
import { handleCacheReport, handleStatus, makeTools, type ToolEnvironment } from './tools.ts'
import { buildNudge, NUDGE_MAX_PER_TURN, meterMediaPriceResolver, resolveTokenCount, type NudgeBudgetState, type NudgeSuppression } from './nudge.ts'
import { ACP_SYSTEM_PROMPT_ORDER } from './system-prompt.ts'
import { ACP_SYSTEM_PROMPT } from './system-prompt.ts'
import { DEFAULT_CONTEXT_WINDOW, probeModelWindow, projectedContextWindow, routeFor, type AcpWindow } from './window.ts'
import {
  blockRegistry,
  buildCompressibleSeqRanges,
  deferCompressPairHide,
  expandShadowedSeqs,
  rebuildBlockLedger,
  runCompactionTransaction,
  shadowedSeqsOf,
  stripOrphanedSurfaceToolMessages,
  hostPriceSummary,
  type KernelRangeView,
} from './region.ts'
import { checkpointCompactionIdOf, isCheckpointNode, mediaBlocksOfSeqs, toolCallIdOfResultEvent } from './messages.ts'
import { shadowedTokensViaMeter } from './host-tokens.ts'
import { deriveBlockAnchor, joinBlockAnchors } from './block-ledger.ts'
import { eventAtOf, sessionEventsOf } from './session-events.ts'
import {
  compileCheckpoint,
  compileRollupCheckpoint,
  countFoldableCheckpoints,
  MAX_FLAT_CHECKPOINTS,
  MAX_FOLD_SUMMARY_RATIO,
  MAX_ROLLUP_BATCH,
  MIN_AUTOFOLD_MESSAGES,
  MIN_AUTOFOLD_TOKENS,
  MIN_FOLD_NET_SAVINGS_TOKENS,
  selectCheckpointRollupRange,
  selectCompactableRange,
  type CheckpointBlockMeta,
  type RollupChildEntry,
} from './selection.ts'
import { installForkInheritance } from './fork-inherit.ts'
import { kernelConfigFor } from './config.ts'
import z from '@deepseek-ai/schemastery'

export { AcpStateStore } from './state.ts'
export { kernelConfigFor, type KernelConfigInput } from './config.ts'
export { ACP_SYSTEM_PROMPT, ACP_SYSTEM_PROMPT_ORDER } from './system-prompt.ts'
export {
  DEFAULT_PROMPTS,
  renderSystemPrompt,
  renderTemplate,
} from './prompts.ts'
export { makeTools, type ToolEnvironment } from './tools.ts'
export { buildNudge, resolveTokenCount, EMERGENCY_NUDGE_MAX_PER_TURN, NUDGE_MAX_PER_TURN, NUDGE_MIN_STEP_GAP, type NudgeBudgetState, type NudgeEnvironment, type NudgeOutcome, type NudgeSuppression } from './nudge.ts'
export {
  DEFAULT_CONTEXT_WINDOW,
  projectedContextWindow,
  type AcpWindow,
} from './window.ts'
export {
  AlreadyCompressedRangeError,
  rebuildBlockLedger,
  resolveSurfaceRange,
  runCompactionTransaction,
  shadowedSeqsOf,
  findOpenTurn,
  assertNoActiveCompaction,
  blockRegistry,
  blockRefForSummarySeq,
  compactionIdsOfKernelBlocks,
  summarySeqOfKernelBlock,
  expandShadowedSeqs,
  hideCompressToolPair,
  stripOrphanedSurfaceToolMessages,
  type AcpBlockLedgerEntry,
  type CompactionTransactionInput,
  type ResolvedSurfaceRange,
} from './region.ts'
export { eventsToCoreMessages, projectEvent, surfaceEventsOf, extractEventText } from './messages.ts'

/** Engine configuration. All knobs are optional; omitted values use the defaults documented in README. */
export interface AcpConfig {
  /**
   * Budget window for pressure decisions, in tokens. Default 128000: a fixed
   * sustainable input budget with autoFold enabled. Set `0` to auto-detect:
   * `tokenMeter.contextPressure().contextWindow`, then an LLM model probe,
   * then DEFAULT_CONTEXT_WINDOW (128k).
   */
  readonly modelContextLimit?: number
  /** Nudge window lower bound (kernel default 0.45; validation only). */
  readonly nudgeMinContextLimitPct?: number
  /** Over-limit nudge line. */
  readonly nudgeMaxContextLimitPct?: number
  /** Emergency nudge line. */
  readonly nudgeEmergencyThresholdPct?: number
  /** One owned overflow recovery per unrelieved overflow. Default 1. */
  readonly maxOverflowRetries?: number
  /**
   * Fold deterministically when the projected request crosses 90% of the
   * budget. This is the VCC-style pressure guard: it keeps a long session
   * inside the window even when the model ignores the advisory nudge.
   * Default true; no model call and no format-specific extraction.
   */
  readonly autoFold?: boolean
}

const DEFAULT_CONFIG: AcpConfig = {
  // Default: a fixed 128k sustainable-input budget with autoFold on. Set 0 to
  // opt back into live-route auto-detection.
  modelContextLimit: 128_000,
  maxOverflowRetries: 1,
  autoFold: true,
  // Earlier than billion-context 0.1.219's 0.45/0.75/0.95: the model-driven
  // path has no automatic emergency fold, so a later over-limit line lets the
  // request grow past the budget before the model acts. 0.40/0.60/0.80 keeps
  // the decision with the model while prompting earlier.
  nudgeMinContextLimitPct: 0.45,
  nudgeMaxContextLimitPct: 0.75,
  nudgeEmergencyThresholdPct: 0.95,
}

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * Read the current value of a Cordis volatile config reference. SettingsForms
 * marks live-editable fields volatile; the loader commits form edits into
 * those references without remounting the plugin, so reads must happen on
 * use rather than once in the constructor.
 */
function currentConfigValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (!(VOLATILE_WRITE in value)) return value
  const get = (value as { get?: unknown }).get
  return typeof get === 'function' ? (get as () => unknown).call(value) : value
}

/** Project plain values out of a resolved config that may carry volatile refs. */
function currentConfigValues(config: Partial<AcpConfig>): Partial<AcpConfig> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(config) as Array<keyof AcpConfig>) {
    const value = currentConfigValue(config[key])
    if (value !== undefined) out[key] = value
  }
  return out as Partial<AcpConfig>
}

/** Resolve defaults and reject an inverted nudge window. */
export function resolveAcpConfig(config: Partial<AcpConfig> = {}): AcpConfig {
  const resolved: AcpConfig = { ...DEFAULT_CONFIG, ...currentConfigValues(config) }
  assertNudgeThresholdOrder(resolved)
  const maxOverflowRetries = resolved.maxOverflowRetries ?? 1
  if (!Number.isInteger(maxOverflowRetries) || maxOverflowRetries < 0) {
    throw new Error(`maxOverflowRetries must be a non-negative integer (got ${maxOverflowRetries})`)
  }
  return { ...resolved, maxOverflowRetries }
}

function assertNudgeThresholdOrder(config: AcpConfig): void {
  const { nudgeMinContextLimitPct: min, nudgeMaxContextLimitPct: max, nudgeEmergencyThresholdPct: emergency } = config
  const describe = `min ${min ?? 'kernel default'} / max ${max ?? 'kernel default'} / emergency ${emergency ?? 'kernel default'}`
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error(`nudge thresholds are inverted (${describe}) — nudgeMinContextLimitPct must be <= nudgeMaxContextLimitPct`)
  }
  if (max !== undefined && emergency !== undefined && max > emergency) {
    throw new Error(`nudge thresholds are inverted (${describe}) — nudgeMaxContextLimitPct must be <= nudgeEmergencyThresholdPct`)
  }
  if (min !== undefined && emergency !== undefined && min > emergency) {
    throw new Error(`nudge thresholds are inverted (${describe}) — nudgeMinContextLimitPct must be <= nudgeEmergencyThresholdPct`)
  }
}

/**
 * Loader-visible Config schema. Every field is volatile so DSH 0.3's plugin
 * settings page can edit it and commit the change into the running instance
 * without a profile restart. Defaults mirror DEFAULT_CONFIG, which makes the
 * form show the effective values before the user overrides anything.
 */
export const AcpPluginConfigSchema = z.object({
  modelContextLimit: z.number().step(1).min(0)
    .description('Sustainable input budget in tokens. 0 auto-detects the live route window.')
    .default(128_000).volatile(),
  nudgeMinContextLimitPct: z.number()
    .description('Lower advisory nudge bound (0-1).')
    .default(0.45).volatile(),
  nudgeMaxContextLimitPct: z.number()
    .description('Over-budget advisory nudge line (0-1).')
    .default(0.75).volatile(),
  nudgeEmergencyThresholdPct: z.number()
    .description('Emergency nudge line (0-1); capped at three injections per user turn.')
    .default(0.95).volatile(),
  maxOverflowRetries: z.number().step(1).min(0)
    .description('Provider-confirmed context-overflow recoveries per unrelieved overflow.')
    .default(1).volatile(),
  autoFold: z.boolean()
    .description('Fold deterministically at 90% of the budget without a model call.')
    .default(true).volatile(),
})

/** One emergency context-overflow compaction, for the recovery log line. */
interface OverflowRecoveryResult {
  readonly start: number
  readonly end: number
  readonly shadowedSeqs: readonly number[]
  readonly shadowedTokenCount: number
}

/**
 * Process-global symbol carrying a unique per-instance id on every
 * `AcpCompactionEngine` so identity survives both separate ESM module loads
 * AND Cordis `Service` proxy wrappers (where `active === this` is false even
 * for the exact same instance).
 */
const ACP_ENGINE_INSTANCE_ID = Symbol.for('dsh-native-billion-context.engineId')

/**
 * The ACP compaction backend. Subclasses the seam exactly like
 * `dsh-compaction-basic`; swaps summarization-driven compaction for
 * model-driven block compression without touching the agent loop.
 */
/** Compose one bounded sticky anchor from rolled-up children (for deeper rollups). */
function composeChildAnchors(children: readonly RollupChildEntry[]): string | undefined {
  return joinBlockAnchors(children.flatMap((child) => (
    child.anchor === undefined ? [] : [{ label: child.kernelBlockId, anchor: child.anchor }]
  )))
}

export class AcpCompactionEngine extends CompactionEngine {
  /** Cross-module, proxy-transparent instance identity checked by `isActiveEngineFor`. */
  readonly [ACP_ENGINE_INSTANCE_ID]: string = randomUUID()
  /**
   * Static plugin config schema — cordis reads `plugin.Config` off the raw
   * plugin value at fiber start and validates the composition row against it
   * (`resolveConfig`). The same schema is what DSH's settings service projects
   * into the plugin page; volatile fields are editable there and committed
   * into the running instance.
   */
  static readonly Config = AcpPluginConfigSchema
  /** The framework-agnostic ACP compression core, reused verbatim. */
  readonly kernel: CompressionCore
  /** Per-session kernel state. */
  readonly store: AcpStateStore
  /** Latest effective configuration, resolved from the live (possibly volatile) entry values. */
  get config(): AcpConfig {
    return resolveAcpConfig(this.configSource)
  }
  /** Resolved prompt templates (validated at construction — fail-fast on template typos). */
  /**
   * The environment wired into tools and nudge. Exposed so tests (and
   * introspection) can assert the forwarding actually happened: the config
   * chain user config → this.config → env → kernelConfigFor is all OPTIONAL
   * fields, so a dropped forwarding line fails typecheck silently and would
   * revive lost-config bugs with every unit test green.
   */
  readonly env: ToolEnvironment

  /** Unified per-session nudge budget: normal + emergency share one turn cap and step gap. */
  private readonly nudgeBudgets = new LruMap<string, NudgeBudgetState>(DEFAULT_SESSION_CACHE_LIMIT)
  /** Successful compress call ids awaiting their tool/result so the pair can be hidden. */
  private readonly compressCallIdsToHide = new Set<string>()
  /** Per provider/model route the resolved window (probe failures cached too). */
  private readonly windowCache = new Map<string, AcpWindow>()
  /** Per route the adapter's per-request output cap (the output reservation); null = undisclosed. */
  private readonly outputReservationCache = new Map<string, number | null>()
  /** Per-agent context-overflow recovery budget (mirrors the host's `overflowRetries`). */
  private readonly overflowRetries = new Map<Agent, number>()
  /** Per-session overflow agents, so session progress can reset the recovery budget. */
  private readonly overflowSessions = new Map<Session, Agent>()
  /** Raw entry config, retaining any live volatile references owned by Cordis. */
  private readonly configSource: Partial<AcpConfig>
  constructor(ctx: Context, config: Partial<AcpConfig> = {}) {
    super(ctx)
    this.configSource = config
    // Validate once eagerly so an inverted band still fails plugin activation.
    resolveAcpConfig(config)
    this.kernel = createCore()
    // The kernel's docFeatures cache (per-doc search features) defaults to an
    // 8MB source-character cap sized for multi-session server processes. A
    // single-user DSH profile routinely has a larger search corpus (all
    // shadowed originals), so the default would re-tokenize the corpus on every
    // search_context call. A larger cap keeps the sampled features cached. The
    // cache uses its own memory; the host already holds a log of this scale.
    setDocCacheCap(128 * 1024 * 1024)
    this.store = new AcpStateStore()
    const engine = this
    const env: ToolEnvironment = {
      kernel: this.kernel,
      store: this.store,
      get modelContextLimit() {
        const limit = engine.config.modelContextLimit
        return limit !== undefined && limit > 0 ? limit : DEFAULT_CONTEXT_WINDOW
      },
      get nudgeMinContextLimitPct() { return engine.config.nudgeMinContextLimitPct },
      get nudgeMaxContextLimitPct() { return engine.config.nudgeMaxContextLimitPct },
      get nudgeEmergencyThresholdPct() { return engine.config.nudgeEmergencyThresholdPct },
      windowFor: (agent) => this.windowFor(agent),
      compressCallIdsToHide: this.compressCallIdsToHide,
      foldNow: async (agent, signal) => {
        const result = await this.foldLargest(agent, signal, { topic: 'absorb', trigger: 'manual' })
        if (result === null) return null
        return { shadowedSeqs: [...result.shadowedSeqs], ...(result.summarySeq === undefined ? {} : { summarySeq: result.summarySeq }) }
      },
    }
    this.env = env
    installForkInheritance(ctx, ctx.logger)

    // Tools and commands may not be registered yet on cold start: cordis
    // starts unrelated composition rows concurrently, so the first
    // `ctx.get('tools')` can legitimately be undefined even though the row
    // ships later in the file. HMR-style reloads always see them (already
    // present), but a fresh process races — the tools silently vanished on
    // restart. Register eagerly, then re-attempt when the service appears
    // (`internal/service`) or the app finishes booting (`ready`); guard so a
    // late callback never double-registers.
    const tools = ctx.get('tools')
    if (tools !== undefined) {
      for (const tool of makeTools(env)) tools.register(tool)
    } else {
      let done = false
      const registerTools = (): void => {
        if (done) return
        const registry = ctx.get('tools')
        if (registry === undefined) return
        done = true
        for (const tool of makeTools(env)) registry.register(tool)
      }
      ctx.on('internal/service', (name: unknown) => {
        if (name === 'tools') registerTools()
      })
    }
    // Slash commands (parity with billion-context's /acp and /acp-cache).
    type CommandRegistry = { register?: (def: unknown) => unknown }
    // Only via ctx.get: reading `ctx.commands` directly trips cordis' inject
    // guard and can prevent the engine from activating. The command registry
    // may not exist yet on cold start, so retry when the service appears just
    // like tools/systemPrompt above.
    const command = {
      name: 'acp',
      description: 'Show ACP context-compression status',
      handler: async (invocation: { agent: Agent; signal: AbortSignal }) => {
        try {
          const out = await handleStatus(env, {}, { agent: invocation.agent, signal: invocation.signal } as unknown as Parameters<typeof handleStatus>[2])
          return { kind: 'success', text: out.text }
        } catch (error) {
          return { kind: 'error', text: `acp: ${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }
    const cacheCommand = {
      name: 'acp-cache',
      description: 'Show ACP surface/cache report',
      handler: async (invocation: { agent: Agent; signal: AbortSignal }) => {
        try {
          const out = await handleCacheReport(env, { agent: invocation.agent, signal: invocation.signal } as unknown as Parameters<typeof handleCacheReport>[1])
          return { kind: 'success', text: out.text }
        } catch (error) {
          return { kind: 'error', text: `acp-cache: ${error instanceof Error ? error.message : String(error)}` }
        }
      },
    }
    let commandsRegistered = false
    const registerCommands = (registry: CommandRegistry | undefined): void => {
      if (commandsRegistered || registry === undefined || typeof registry.register !== 'function') return
      commandsRegistered = true
      const register = registry.register.bind(registry)
      for (const def of [command, cacheCommand]) {
        try { register(def) } catch { /* command service shape may differ across hosts */ }
      }
    }
    registerCommands(ctx.get('commands') as CommandRegistry | undefined)
    if (!commandsRegistered) {
      ctx.on('internal/service', (name: unknown) => {
        if (name === 'commands') registerCommands(ctx.get('commands') as CommandRegistry | undefined)
      })
    }

    // After a successful compress tool result is appended, hide its
    // call/result pair. The durable summary node was inserted mid-turn (before
    // the result), so leaving the pair visible would put a user message between
    // an assistant tool_calls block and its tool response — strict providers
    // reject that request with HTTP 400 (issue #18).
    ctx.on('session/event', (session, event) => {
      // An assistant message on a session that just overflowed means the retry
      // (or a later request) made progress: reset that agent's overflow budget
      // so a FUTURE overflow gets a fresh recovery chance (host parity).
      if (event.type === 'assistant/message') {
        const overflowAgent = this.overflowSessions.get(session)
        if (overflowAgent !== undefined) {
          this.overflowRetries.delete(overflowAgent)
          // Drop the reverse lookup as well: it exists ONLY to find the agent
          // whose budget must be reset, and both terminal paths (progress, or
          // idle after an unrelieved overflow) walk through here — keeping it
          // would retain the session and its state for the engine's lifetime.
          this.overflowSessions.delete(session)
        }
      }
      if (event.type !== 'tool/result') return
      // One shared extractor (rule 10): message-level field first, then the
      // nested tool-result block, then source.callId — one implementation for
      // call/result pairing everywhere, never a per-listener copy.
      const callId = toolCallIdOfResultEvent(event)
      if (typeof callId !== 'string' || !this.compressCallIdsToHide.has(callId)) return
      this.compressCallIdsToHide.delete(callId)
      // session.append is NOT reentrant: calling it synchronously inside this
      // session/event dispatch (the outer append still holds the reentry lock)
      // throws "session append cannot reenter while another append is being
      // published" on live, store-attached sessions, and the dispatcher
      // silently swallows the error — the hide would be a no-op. Defer it to a
      // microtask: microtasks drain after the append fully publishes and
      // before the agent loop resumes, so the pair is hidden before the next
      // request is built.
      deferCompressPairHide(session, callId, event.seq, (error) => {
        ctx.logger.warn(`dsh-native-billion-context: hide compress call/result pair failed: ${String(error)}`)
      })
    })
    ctx.on('agent/pre-step', async (payload, next) => {
      if (!this.isActiveEngineFor(payload.agent)) return next()
      // A crash-interrupted tool leaves an orphan call/result on the surface:
      // it corrupts the pairing balance cache AND can 400 the next request
      // (strict providers reject tool messages without their call/response).
      // Clean them before EVERY step — not only when a nudge fires — so a
      // low-pressure session never hits the orphan 400 (issue #18). No call is
      // in flight at pre-step (the previous step's tools all landed), so the
      // default empty in-flight set is safe.
      stripOrphanedSurfaceToolMessages(payload.agent.session)
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const window = await this.windowFor(payload.agent)
      const meter = ctx.get('tokenMeter') as { estimateMessage?: (message: unknown) => number } | undefined
      const incomingTokens = payload.messages.reduce((sum, message) => {
        const estimated = meter?.estimateMessage?.(message)
        if (typeof estimated === 'number' && estimated > 0) return sum + estimated
        return sum + Math.ceil(JSON.stringify(message.content ?? '').length / 4)
      }, 0)
      if (this.config.autoFold !== false) {
        const pressure = ctx.get('tokenMeter') as { contextPressure?: (session: Session) => { pressureTokens?: number } } | undefined
        const used = pressure?.contextPressure?.(payload.agent.session)?.pressureTokens ?? 0
        if (used > 0) {
          if (used + incomingTokens >= window.limit * 0.9 && payload.agent.session.surface.nodes.length > 6) {
            try {
              const folded = await this.foldLargest(payload.agent, payload.signal, {
                topic: 'automatic pressure fold',
                allowRollupOnEmpty: false,
                minMessages: MIN_AUTOFOLD_MESSAGES,
                minTokens: MIN_AUTOFOLD_TOKENS,
                enforceNetSavings: true,
                strategy: 'largest',
                trigger: 'pressure',
              })
              if (folded !== null) {
                ctx.logger.info(`dsh-native-billion-context: automatic pressure fold at ${Math.round((used + incomingTokens) / 1000)}k / ${Math.round(window.limit / 1000)}k`)
              }
              // Re-measure pressure after folding so we never fire a second
              // KV-cache-busting rollup in the same step when pressure already
              // dropped below 85%.
              const usedAfter = folded !== null
                ? (pressure?.contextPressure?.(payload.agent.session)?.pressureTokens ?? 0)
                : used
              const foldableCheckpoints = countFoldableCheckpoints(payload.agent.session, 1, 0)
              const needRollupAfterEmpty = folded === null && foldableCheckpoints >= 4
              const needRollupForCap = foldableCheckpoints >= MAX_FLAT_CHECKPOINTS
                && usedAfter + incomingTokens >= window.limit * 0.85
              if (needRollupAfterEmpty || needRollupForCap) {
                const rolled = await this.rollupOldestCheckpoints(payload.agent, payload.signal, {
                  topic: 'checkpoint rollup',
                })
                if (rolled !== null) {
                  ctx.logger.info(`dsh-native-billion-context: rolled up ${rolled.shadowedSeqs.length} oldest checkpoint(s) into a flat pointer block`)
                }
              }
            } catch (error) {
              ctx.logger.warn(`dsh-native-billion-context: automatic pressure fold failed: ${String(error)}`)
            }
          }
        }
      }
      const outcome = buildNudge(
        payload.agent,
        { ...env, modelContextLimit: window.limit },
        this.nudgeBudgets,
        (reason: NudgeSuppression) => {
          // A kernel-requested nudge was suppressed by the unified budget or
          // step gap: log WHY so silence is distinguishable from a bug.
          if (reason === 'turn-budget') {
            ctx.logger.warn(
              `dsh-native-billion-context: nudge suppressed — per-turn budget of ${NUDGE_MAX_PER_TURN} spent (session ${payload.agent.session.id})`,
            )
          } else if (reason === 'step-gap') {
            ctx.logger.info(
              `dsh-native-billion-context: nudge suppressed — minimum step gap not met (session ${payload.agent.session.id})`,
            )
          }
        },
        incomingTokens,
        { turn: payload.turn, step: payload.step },
      )
      if (outcome === null) return decision
      return { kind: 'enter', messages: [...decision.messages, outcome.message] }
    })
    // ── Context-overflow recovery ───────────────────────────────────────
    // The seam rethrows a failed request unless a listener answers
    // `agent/request-error` with `{ kind: 'retry' }`. The pressure half is
    // deliberately model-driven (the pre-step listener above only nudges), but
    // the overflow half is the ONE automatic action: on a provider-confirmed
    // CONTEXT_WINDOW_EXCEEDED the engine emergency-compacts the oldest
    // retained-tail span (a durable, model-free compiled checkpoint; originals
    // stay in the log for search_context/decompress) and asks the loop to
    // retry. Without this
    // listener the error was rethrown unretried.
    ctx.on('agent/status', ({ agent, status }) => {
      if (!this.isActiveEngineFor(agent)) return
      if (status !== 'idle') return
      this.overflowRetries.delete(agent)
      this.overflowSessions.delete(agent.session)
    })
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (!this.isActiveEngineFor(agent)) return next()
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowSessions.set(agent.session, agent)
      const retries = this.overflowRetries.get(agent) ?? 0
      // `resolveAcpConfig` normalizes the value, so this fallback only guards a
      // future config shape; it MUST stay 1 (the host's own default) — reading 0
      // here would disable overflow recovery for a key that was never set to 0.
      const max = this.config.maxOverflowRetries ?? 1
      if (retries >= max) {
        this.ctx.logger.warn(
          `dsh-native-billion-context: context-overflow recovery budget spent (${max} retries) for session ${agent.session.id}; preserving the original request error`,
        )
        return next()
      }
      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.foldLargest(agent, signal, {
          topic: 'context-overflow recovery',
          allowRollupOnEmpty: true,
          trigger: 'overflow',
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          // The durable transaction landed but the follow-through threw: the
          // surface shrank, so retrying from the replacement surface is the
          // best move even though the bookkeeping failed.
          this.ctx.logger.warn(
            `dsh-native-billion-context: context-overflow compaction failed after durable surface progress: ${message}; retrying from the replacement surface`,
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        this.ctx.logger.warn(
          `dsh-native-billion-context: context-overflow compaction failed: ${message}; ${signal.aborted ? 'cancellation prevents retry' : 'preserving the original request error'}`,
        )
        return next()
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) {
        this.ctx.logger.info(
          `compaction (context overflow recovery): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, ~${result.shadowedTokenCount} tokens)`,
        )
      }
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
    // The load-bearing ACP guidance lives in the system prompt ONCE; nudges
    // stay short and advisory (model-driven: the model decides). The
    // systemPrompt service may not be registered yet on cold start (cordis
    // starts unrelated composition rows concurrently), so apply the same
    // retry pattern as tools and commands: eager registration, then
    // re-attempt when the service appears via `internal/service`; guard so a
    // late callback never double-registers.
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt !== undefined) {
      systemPrompt.section({
        name: 'dsh-native-billion-context',
        order: ACP_SYSTEM_PROMPT_ORDER,
        text: ACP_SYSTEM_PROMPT,
      })
    } else {
      let done = false
      const registerSystemPrompt = (): void => {
        if (done) return
        const registry = ctx.get('systemPrompt')
        if (registry === undefined) return
        done = true
        registry.section({
          name: 'dsh-native-billion-context',
          order: ACP_SYSTEM_PROMPT_ORDER,
          text: ACP_SYSTEM_PROMPT,
        })
      }
      ctx.on('internal/service', (name: unknown) => {
        if (name === 'systemPrompt') registerSystemPrompt()
      })
    }
  }

  /**
   * True when this instance should handle `agent`'s lifecycle hooks.
   *
   * When a Web preset overrides `compaction-basic` with its own isolated
   * `dsh-native-billion-context` instance, Cordis isolates only the
   * `ctx.compaction` service — NOT `agent/pre-step`, `agent/request-error`, or
   * `agent/status` waterfalls. Both the host-level bundle instance and the
   * preset's isolated instance then fire on every step, causing double
   * `acp-nudge` messages, diverged `AcpStateStore` ledgers, and double
   * overflow-retry budgets.
   *
   * Yield whenever the agent's active compaction service (preset-isolated via
   * `agentPresets.serviceFor`, falling back to `agent.ctx.get('compaction')`)
   * is a *different* `AcpCompactionEngine` instance. Keep running when the
   * preset mounts a different backend (e.g. clean Web profile with default
   * `compaction-basic`), so host-level nudges and `autoFold` stay active.
   */
  private isActiveEngineFor(agent: Agent): boolean {
    const presets = this.ctx.get('agentPresets') as
      | { serviceFor?: (target: Agent, name: string) => unknown }
      | undefined
    const active = presets?.serviceFor?.(agent, 'compaction') ?? agent.ctx?.get?.('compaction')
    if (active === undefined || active === this || typeof active !== 'object' || active === null) return true
    const activeId = (active as Record<PropertyKey, unknown>)[ACP_ENGINE_INSTANCE_ID]
    return typeof activeId !== 'string' || activeId === '' || activeId === this[ACP_ENGINE_INSTANCE_ID]
  }

  /**
   * Resolve the effective context window for an agent. An explicitly
   * configured `modelContextLimit` (the default 128000) always wins (no
   * probe); `0` opts into auto-detection. Otherwise the live
   * session projection (`contextPressure.contextWindow`) is preferred when it
   * discloses one — it tracks the session's CURRENT route, so a mid-session
   * model switch repairs itself without a restart or config (see
   * projectedContextWindow). Falls back to probing the model's real window
   * via `agent.ctx.llm.resolveModelInfo` (cached per provider/model route,
   * probe failures cached too) and finally to DEFAULT_CONTEXT_WINDOW when
   * auto-detection is disabled or unavailable. On the auto-detected paths the
   * adapter's per-request output cap is then SUBTRACTED from the window
   * (applyReservation): every downstream usage computation must run against
   * the SUSTAINABLE input budget (window minus output reservation), not the
   * raw window — a 96K window with a 16K cap carries at most 80K of input,
   * so the raw denominator understates usage by cap/window (≈17% there, and
   * far worse on short-window models). An explicit limit keeps the operator's
   * exact value (they own the denominator); a failed probe keeps the raw
   * fallback.
   */
  async windowFor(agent: Agent): Promise<AcpWindow> {
    const live = this.config
    if (live.modelContextLimit !== undefined && live.modelContextLimit > 0) {
      return { limit: live.modelContextLimit, source: 'explicit' }
    }
    // The per-route output cap must be looked up against the session's LIVE
    // route or it lags one switch behind (a stale agent.options snapshot names
    // the PREVIOUS route) — routeFor owns that fallback chain for every caller.
    const { provider, model } = routeFor(agent)
    const key = `${provider}\0${model}`
    // Projection source first: it reflects the live route (agent.options is a
    // stale snapshot after a model switch), and it is not cached here because
    // the projection itself refreshes on every request — caching would freeze
    // the old model's window for the whole process (the false-EMERGENCY trap).
    const projected = projectedContextWindow(agent)
    if (projected !== null) {
      // The window comes from the live projection; the output cap comes from
      // the (cached) model probe for the LIVE route — the projection schema
      // carries no cap, so the cap follows the live provider/model resolved
      // above (agent.options only as the pre-first-request fallback).
      const cap = await this.outputCapFor(agent, provider, model)
      return this.applyReservation({ limit: projected, source: 'projection', provider, model }, cap)
    }
    const cached = this.windowCache.get(key)
    if (cached !== undefined) return cached
    let window: AcpWindow
    let cap: number | null = null
    {
      const probe = await probeModelWindow(agent, provider, model)
      cap = probe.outputReservation
      if (probe.contextWindow === null) {
        // Probe failures are cached below too, so the 128K fallback sticks for
        // the whole process lifetime — a gateway operator who fixes the model
        // API must restart (or set modelContextLimit) before the probe retries.
        // Warn loudly instead of failing silently: pressure numbers computed
        // against the fallback are what issue #63's false emergency nudges
        // came from (a gateway that disclosed no window read as ~55% of 128K
        // when the real window was 1M).
        this.ctx.logger.warn(
          `dsh-native-billion-context: context-window auto-detection failed for ${provider}/${model} — using the ${DEFAULT_CONTEXT_WINDOW} fallback (set modelContextLimit, or restart after fixing the route, to re-probe)`,
        )
        window = { limit: DEFAULT_CONTEXT_WINDOW, source: 'default', provider, model, probeFailed: true }
        cap = null // the probe failed or disclosed nothing — no cap either
      } else {
        window = { limit: probe.contextWindow, source: 'auto', provider, model }
      }
    }
    window = this.applyReservation(window, cap)
    this.windowCache.set(key, window)
    return window
  }

  /**
   * The adapter's per-request output cap for a route, from one
   * probeModelWindow call (a local catalog lookup — no request is sent),
   * cached per route like the window itself.
   */
  private async outputCapFor(agent: Agent, provider: string, model: string): Promise<number | null> {
    if (provider === '' || model === '') return null
    const key = `${provider}\0${model}`
    const known = this.outputReservationCache.get(key)
    if (known !== undefined) return known
    const cap = (await probeModelWindow(agent, provider, model)).outputReservation
    this.outputReservationCache.set(key, cap)
    return cap
  }

  /**
   * Subtract the output reservation from a resolved window: `limit` becomes
   * the SUSTAINABLE input budget (`rawLimit - outputReserved`) that every
   * downstream usage computation (nudge tiers, truncate, growth) measures
   * against. No-op when the cap is unknown or not smaller than the window
   * (degenerate config) — the raw-window behavior is preserved.
   */
  private applyReservation(window: AcpWindow, cap: number | null): AcpWindow {
    if (cap === null || cap >= window.limit) return window
    return { ...window, rawLimit: window.limit, outputReserved: cap, limit: window.limit - cap }  }

  /** Allocate the next non-colliding `bN` kernel block ref from the durable registry. */
  private nextKernelBlockIdFor(session: Session): string {
    const registry = blockRegistry(session)
    let max = 0
    for (const entry of registry) {
      if (/^b\d+$/.test(entry.kernelBlockId)) {
        const num = Number(entry.kernelBlockId.slice(1))
        if (Number.isInteger(num)) max = Math.max(max, num)
      }
    }
    return `b${max + 1}`
  }

  /** Build checkpoint pointer metadata keyed by surface summary seq. */
  private checkpointMetaBySeq(session: Session): Map<number, CheckpointBlockMeta> {
    const events = sessionEventsOf(session)
    const ledger = rebuildBlockLedger(events)
    const byId = new Map(ledger.map((entry) => [entry.blockId, entry]))
    const tokenMemo = new Map<string, number>()
    const visiting = new Set<string>()
    const effectiveTokensOf = (entry: (typeof ledger)[number]): number => {
      const cached = tokenMemo.get(entry.blockId)
      if (cached !== undefined) return cached
      if (typeof entry.effectiveTokenCount === 'number' && entry.effectiveTokenCount > 0) {
        tokenMemo.set(entry.blockId, entry.effectiveTokenCount)
        return entry.effectiveTokenCount
      }
      if (visiting.has(entry.blockId)) return entry.shadowedTokenCount
      visiting.add(entry.blockId)
      let resolved = entry.shadowedTokenCount
      if (entry.tier > 1 && entry.parentBlockIds.length > 0) {
        let sum = 0
        for (const parentId of entry.parentBlockIds) {
          const parent = byId.get(parentId)
          if (parent !== undefined) sum += effectiveTokensOf(parent)
        }
        if (sum > resolved) resolved = sum
      }
      visiting.delete(entry.blockId)
      tokenMemo.set(entry.blockId, resolved)
      return resolved
    }
    const map = new Map<number, CheckpointBlockMeta>()
    for (const reg of blockRegistry(session)) {
      if (reg.summarySeq === null) continue
      const entry = byId.get(reg.blockId)
      if (entry === undefined) continue
      const expanded = expandShadowedSeqs(session, reg.blockId)
      const range = expanded.length > 0
        ? `${expanded[0]}..${expanded[expanded.length - 1]}`
        : entry.shadowedSeqs.length > 0
          ? `${entry.shadowedSeqs[0]}..${entry.shadowedSeqs[entry.shadowedSeqs.length - 1]}`
          : undefined
      map.set(reg.summarySeq, {
        kernelBlockId: reg.kernelBlockId,
        blockId: reg.blockId,
        tier: reg.tier,
        topic: entry.topic ?? 'checkpoint',
        items: expanded.length > 0 ? expanded.length : entry.shadowedSeqs.length,
        tokens: effectiveTokensOf(entry),
        ...((entry.anchor ?? deriveBlockAnchor(entry.summary)) === undefined
          ? {}
          : { anchor: entry.anchor ?? deriveBlockAnchor(entry.summary) }),
        ...(range === undefined ? {} : { range }),
      })
    }
    return map
  }

  /** Collect parent lineage and next tier for any checkpoint carriers inside `shadowed`. */
  private parentLineageForSpan(
    session: Session,
    shadowed: readonly number[],
  ): { parentBlockIds: string[]; tier: 1 | 2 | 3 } {
    const registry = blockRegistry(session)
    const byBlockId = new Map(registry.map((entry) => [entry.blockId, entry]))
    const parentBlockIds: string[] = []
    let maxParentTier = 0
    for (const seq of shadowed) {
      const event = eventAtOf(session, seq)
      if (event === undefined || !isCheckpointNode(event)) continue
      const compactionId = checkpointCompactionIdOf(event)
      if (compactionId === null) continue
      const reg = byBlockId.get(compactionId)
      if (reg === undefined) continue
      if (!parentBlockIds.includes(reg.blockId)) {
        parentBlockIds.push(reg.blockId)
        maxParentTier = Math.max(maxParentTier, reg.tier)
      }
    }
    const tier: 1 | 2 | 3 = maxParentTier === 0
      ? 1
      : maxParentTier === 1
        ? 2
        : 3
    return { parentBlockIds, tier }
  }

  /**
   * Explicitly roll up the oldest contiguous run of flat checkpoint carriers
   * into one flat pointer-only tier-2/3 block (never inlining old bodies).
   */
  private async rollupOldestCheckpoints(
    agent: Agent,
    signal: AbortSignal,
    options: { readonly topic: string; readonly sourceCommandId?: string; readonly maxCount?: number },
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    const session = agent.session
    const rollup = selectCheckpointRollupRange(session, 1, 0, 2, options.maxCount ?? MAX_ROLLUP_BATCH)
    if (rollup === null) return null
    const metaBySeq = this.checkpointMetaBySeq(session)
    const children: RollupChildEntry[] = []
    for (const seq of rollup.shadowedSeqs) {
      const meta = metaBySeq.get(seq)
      if (meta === undefined) continue
      children.push({
        kernelBlockId: meta.kernelBlockId,
        summarySeq: seq,
        tier: meta.tier,
        topic: meta.topic,
        items: meta.items,
        tokens: meta.tokens,
        range: meta.range ?? `${seq}..${seq}`,
        ...(meta.anchor === undefined ? {} : { anchor: meta.anchor }),
      })
    }
    if (children.length < 2) return null
    const { parentBlockIds, tier } = this.parentLineageForSpan(session, rollup.shadowedSeqs)
    const kernelBlockId = this.nextKernelBlockIdFor(session)
    const shadowedTokenCount = shadowedTokensViaMeter(session, rollup.shadowedSeqs, agent.ctx)
    const effectiveTokenCount = children.reduce((sum, c) => sum + c.tokens, 0)
    const media = mediaBlocksOfSeqs(session, rollup.shadowedSeqs)
    const compiled = compileRollupCheckpoint(children, {
      topic: options.topic,
      kernelBlockId,
      tier,
    })
    const { provider, model } = routeFor(agent)
    const rollupAnchor = composeChildAnchors(children) ?? deriveBlockAnchor(compileRollupCheckpoint(children, {
      topic: options.topic,
      kernelBlockId,
      tier,
    }))
    const effectiveMessageIds = [...new Set(
      parentBlockIds.flatMap((id) => expandShadowedSeqs(session, id)),
    )].sort((a, b) => a - b).map(String)
    const { compactionId, seqs } = runCompactionTransaction(session, {
      start: rollup.start,
      end: rollup.end,
      shadowedSeqs: rollup.shadowedSeqs,
      summary: [{ type: 'text', text: compiled }, ...media],
      shadowedTokenCount,
      effectiveTokenCount,
      provider,
      model,
      tier,
      kernelBlockId,
      topic: options.topic,
      origin: 'engine',
      trigger: 'rollup',
      ...(rollupAnchor === undefined ? {} : { anchor: rollupAnchor }),
      summaryScope: 'range-only',
      ...(parentBlockIds.length === 0 ? {} : { parentBlockIds }),
      directMessageIds: rollup.shadowedSeqs.map(String),
      effectiveMessageIds: effectiveMessageIds.length > 0 ? effectiveMessageIds : rollup.shadowedSeqs.map(String),
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
    })
    this.store.delete(session)
    return {
      compactionId: compactionId as CompactionResult['compactionId'],
      ...(options.sourceCommandId === undefined
        ? {}
        : { sourceCommandId: options.sourceCommandId as CompactionResult['sourceCommandId'] }),
      startSeq: seqs[0] as CompactionResult['startSeq'],
      summarySeq: seqs[1] as CompactionResult['summarySeq'],
      endSeq: seqs[3] as CompactionResult['endSeq'],
      summary: [{ type: 'text', text: compiled }, ...media],
      shadowedRange: { start: rollup.start as CompactionResult['shadowedRange']['start'], end: rollup.end as CompactionResult['shadowedRange']['end'] },
      shadowedSeqs: rollup.shadowedSeqs as CompactionResult['shadowedSeqs'],
      shadowedTokenCount,
    }
  }

  /**
   * Deterministic fold of the oldest uncompacted retained-tail range.
   *
   * Shared by `/compact` (idle, owner null), `absorb`, automatic pressure fold,
   * and provider-confirmed overflow recovery. No LLM call: the checkpoint is a
   * flat, engine-written seq-pointered index, registered with a real `bN`
   * kernel block id in the durable block ledger so `summaryOfBlockId` and
   * `liveCheckpointCarriersInSpan` stay aligned.
   */
  private async foldLargest(
    agent: Agent,
    signal: AbortSignal,
    options: {
      readonly topic: string
      readonly sourceCommandId?: string
      readonly allowRollupOnEmpty?: boolean
      readonly minMessages?: number
      readonly minTokens?: number
      readonly enforceNetSavings?: boolean
      readonly strategy?: 'first' | 'largest'
      /** Provenance recorded on the block ledger (and shown by the UI). */
      readonly trigger?: 'manual' | 'pressure' | 'overflow'
    },
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    const session = agent.session
    const selected = selectCompactableRange(session, 1, 0, {
      ...(options.minMessages === undefined ? {} : { minMessages: options.minMessages }),
      ...(options.minTokens === undefined ? {} : { minTokens: options.minTokens }),
      ...(options.strategy === undefined ? {} : { strategy: options.strategy }),
    })
    if (selected === null) {
      if (options.allowRollupOnEmpty === true) {
        return this.rollupOldestCheckpoints(agent, signal, {
          topic: `${options.topic} rollup`,
          ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
        })
      }
      return null
    }
    const shadowed = shadowedSeqsOf(session, selected.start, selected.end)
    if (shadowed.length === 0) return null
    const shadowedTokenCount = shadowedTokensViaMeter(session, shadowed, agent.ctx)
    const media = mediaBlocksOfSeqs(session, shadowed)
    const kernelBlockId = this.nextKernelBlockIdFor(session)
    const { parentBlockIds, tier } = this.parentLineageForSpan(session, shadowed)
    const compiled = compileCheckpoint(session, shadowed, {
      topic: options.topic,
      kernelBlockId,
      blockBySeq: this.checkpointMetaBySeq(session),
    })
    const compiledAnchor = deriveBlockAnchor(compiled)
    if (options.enforceNetSavings === true) {
      // Host-meter vocabulary: the net-savings gate must price the replacement
      // checkpoint the same way the host prices the folded originals.
      const compiledTokens = hostPriceSummary([{ type: 'text', text: compiled }, ...media])
      const netSavings = shadowedTokenCount - compiledTokens
      if (netSavings < MIN_FOLD_NET_SAVINGS_TOKENS || compiledTokens >= shadowedTokenCount * MAX_FOLD_SUMMARY_RATIO) {
        this.ctx.logger.info(
          `dsh-native-billion-context: skipped low-yield auto-fold (${shadowed.length} msgs, ${shadowedTokenCount} → ${compiledTokens} tok, net ${netSavings})`,
        )
        if (options.allowRollupOnEmpty === true) {
          return this.rollupOldestCheckpoints(agent, signal, {
            topic: `${options.topic} rollup`,
            ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
          })
        }
        return null
      }
    }
    const { provider, model } = routeFor(agent)
    const effectiveMessageIds = parentBlockIds.length === 0
      ? shadowed.map(String)
      : [...new Set([
          ...shadowed.filter((seq) => {
            const event = eventAtOf(session, seq)
            return event === undefined || !isCheckpointNode(event)
          }),
          ...parentBlockIds.flatMap((id) => expandShadowedSeqs(session, id)),
        ])].sort((a, b) => a - b).map(String)
    const { compactionId, seqs } = runCompactionTransaction(session, {
      start: selected.start,
      end: selected.end,
      shadowedSeqs: shadowed,
      summary: [{ type: 'text', text: compiled }, ...media],
      shadowedTokenCount,
      provider,
      model,
      tier,
      kernelBlockId,
      topic: options.topic,
      origin: 'engine',
      trigger: options.trigger ?? 'manual',
      ...(compiledAnchor === undefined ? {} : { anchor: compiledAnchor }),
      summaryScope: 'range-only',
      ...(parentBlockIds.length === 0 ? {} : { parentBlockIds }),
      directMessageIds: shadowed.map(String),
      effectiveMessageIds,
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
    })
    this.store.delete(session)
    return {
      compactionId: compactionId as CompactionResult['compactionId'],
      ...(options.sourceCommandId === undefined
        ? {}
        : { sourceCommandId: options.sourceCommandId as CompactionResult['sourceCommandId'] }),
      startSeq: seqs[0] as CompactionResult['startSeq'],
      summarySeq: seqs[1] as CompactionResult['summarySeq'],
      endSeq: seqs[3] as CompactionResult['endSeq'],
      summary: [{ type: 'text', text: compiled }, ...media],
      shadowedRange: { start: selected.start as CompactionResult['shadowedRange']['start'], end: selected.end as CompactionResult['shadowedRange']['end'] },
      shadowedSeqs: shadowed as CompactionResult['shadowedSeqs'],
      shadowedTokenCount,
    }
  }

  /**
   * Automatic pressure stays advisory (the pre-step nudge is the driver); the
   * only automatic fold is one provider-confirmed context-overflow recovery.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    if (trigger === 'context-overflow') {
      return this.foldLargest(agent, signal, {
        topic: 'context-overflow recovery',
        allowRollupOnEmpty: true,
        trigger: 'overflow',
      })
    }
    // `pressure`: the model decides; the pre-step listener already injected the
    // range table. Never summarize behind the model's back.
    return null
  }

  /**
   * Official `/compact`: an idle, standalone fold of the oldest retained-tail
   * range into a compiled checkpoint, then a durability checkpoint. This is the
   * backend-independent command contract the host `command-compact` calls.
   */
  override async compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CompactionResult['sourceCommandId'],
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return await agent.runMaintenance(async (agentSignal) => {
        const operation = AbortSignal.any([agentSignal, signal])
        try {
          operation.throwIfAborted()
          const result = await this.foldLargest(agent, operation, {
            topic: 'manual /compact',
            trigger: 'manual',
            ...(sourceCommandId === undefined ? {} : { sourceCommandId: String(sourceCommandId) }),
          })
          if (result !== null) {
            const sessions = this.ctx.get('sessions') as unknown as {
              flush?(session: Session): Promise<boolean>
            } | undefined
            if (sessions?.flush !== undefined) {
              try {
                await sessions.flush(agent.session)
              } catch (error) {
                throw new ManualCompactionError('persistence', 'manual compaction durability checkpoint failed', { cause: error })
              }
            }
          }
          return result
        } catch (error) {
          if (agentSignal.aborted || signal.aborted) {
            throw new ManualCompactionError('cancelled', 'manual compaction was cancelled', { cause: error })
          }
          if (error instanceof ManualCompactionError) throw error
          throw new ManualCompactionError('summary', `manual compaction could not fold a range: ${String(error)}`, { cause: error })
        }
      })
    } catch (error) {
      if (error instanceof ManualCompactionError) throw error
      throw new ManualCompactionError('busy', 'manual compaction requires an idle agent with no waking queued work', { cause: error })
    }
  }

  /**
   * Fold one caller-supplied balanced surface span. The core does not call
   * this, but the seam exposes it and tools/tests may; it uses the same durable
   * transaction and a compiled checkpoint (no second LLM call).
   */
  override async compactRegion(
    start: number,
    end: number,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    signal?.throwIfAborted()
    const session = agent.session
    const shadowed = shadowedSeqsOf(session, start, end)
    if (shadowed.length === 0) {
      throw new ManualCompactionError('summary', `compactRegion: ${start}..${end} is not a non-empty surface span`)
    }
    const kernelBlockId = this.nextKernelBlockIdFor(session)
    const { parentBlockIds, tier } = this.parentLineageForSpan(session, shadowed)
    const summary = compileCheckpoint(session, shadowed, {
      topic: 'compactRegion',
      kernelBlockId,
      blockBySeq: this.checkpointMetaBySeq(session),
    })
    const regionAnchor = deriveBlockAnchor(summary)
    const shadowedTokenCount = shadowedTokensViaMeter(session, shadowed, agent.ctx)
    const media = mediaBlocksOfSeqs(session, shadowed)
    const { provider, model } = routeFor(agent)
    const effectiveMessageIds = parentBlockIds.length === 0
      ? shadowed.map(String)
      : [...new Set([
          ...shadowed.filter((seq) => {
            const event = eventAtOf(session, seq)
            return event === undefined || !isCheckpointNode(event)
          }),
          ...parentBlockIds.flatMap((id) => expandShadowedSeqs(session, id)),
        ])].sort((a, b) => a - b).map(String)
    const { compactionId, seqs } = runCompactionTransaction(session, {
      start,
      end,
      shadowedSeqs: shadowed,
      summary: [{ type: 'text', text: summary }, ...media],
      shadowedTokenCount,
      provider,
      model,
      tier,
      kernelBlockId,
      topic: 'compactRegion',
      origin: 'engine',
      trigger: 'manual',
      ...(regionAnchor === undefined ? {} : { anchor: regionAnchor }),
      summaryScope: 'range-only',
      ...(parentBlockIds.length === 0 ? {} : { parentBlockIds }),
      directMessageIds: shadowed.map(String),
      effectiveMessageIds,
    })
    this.store.delete(session)
    return {
      compactionId: compactionId as CompactionResult['compactionId'],
      startSeq: seqs[0] as CompactionResult['startSeq'],
      summarySeq: seqs[1] as CompactionResult['summarySeq'],
      endSeq: seqs[3] as CompactionResult['endSeq'],
      summary: [{ type: 'text', text: summary }, ...media],
      shadowedRange: { start: start as CompactionResult['shadowedRange']['start'], end: end as CompactionResult['shadowedRange']['end'] },
      shadowedSeqs: shadowed as CompactionResult['shadowedSeqs'],
      shadowedTokenCount,
    }
  }
}

export default AcpCompactionEngine
