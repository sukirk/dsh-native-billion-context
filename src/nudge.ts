/**
 * ACP nudge: the kernel's compression recommendation, rendered as an
 * injected user message with a seq-based compressible-range table (D1:
 * "seq is the ref" — DSH has no in-memory message rewrite hook, so the model
 * targets ranges by surface seq rather than by <acp> tags).
 * @module dsh-native-billion-context/nudge
 */

import {
  COMPRESS_PHILOSOPHY,
  HOW_TO_COMPRESS_RULES,
  TIER2_DISTILL_RULES,
  TIER3_CONDENSE_RULES,
  defaultCountTokens,
  renderNudgeText,
  type CompressionCore,
  type CompressionState,
  type ContextBreakdown,
  type CoreMessage,
  type NudgeDecision,
} from 'acp-kernel'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AcpStateStore } from './state.ts'
import { allLogMessages, eventsToCoreMessages, isCheckpointNode, surfaceEventsOf } from './messages.ts'
import {
  blockRegistry,
  buildCompressibleSeqRanges,
  expandShadowedSeqs,
  findOpenTurn,
  summarySeqOfKernelBlock,
  surfaceSummary,
  type KernelRangeView,
  type MediaPriceOf,
  type SeqCompressibleRange,
} from './region.ts'
import { mediaPriceViaMeter } from './host-tokens.ts'
import { sessionEventsOf } from './session-events.ts'
import { projectionValues, type ProjectionProbe } from './window.ts'
import { kernelConfigFor, type KernelConfigInput } from './config.ts'
import { DEFAULT_PROMPTS, renderTemplate, type ResolvedPrompts } from './prompts.ts'

/**
 * The philosophy and compression-rule blocks already live in the system prompt
 * and the tool descriptions. Repeating them in every nudge charges for the same
 * text again, so the nudge carries only "time to compress" and "which ranges".
 *
 * The four texts are imported from acp-kernel and are removed from already
 * rendered nudge text. When acp-kernel offers a render option that omits these
 * guidance blocks, stripNudgeGuidance can be retired.
 */
const GUIDANCE_BLOCKS = [COMPRESS_PHILOSOPHY, HOW_TO_COMPRESS_RULES, TIER2_DISTILL_RULES, TIER3_CONDENSE_RULES] as const

export function stripNudgeGuidance(text: string): string {
  let out = text
  for (const block of GUIDANCE_BLOCKS) out = out.split(block).join('')
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

/** Kernel inputs the nudge path shares with the compress tool. */
export interface NudgeEnvironment extends KernelConfigInput {
  readonly kernel: CompressionCore
  readonly store: AcpStateStore
}

export interface NudgeOutcome {
  readonly message: UserMessage
  readonly emergency: boolean
  /** Surface-seq ranges the same geometry offered the model in the table. */
  readonly ranges: readonly SeqCompressibleRange[]
}

/**
 * Resolve the best available token count for ACP pressure decisions.
 *
 * Priority chain:
 * 1. `sessionProjections.contextPressure.projectedTokens` — matches the UI's
 *    context-occupancy display (includes fixed overhead: system prompt, tool
 *    definitions, AGENTS.md, etc.). Provider-anchored; reacts to compaction.
 * 2. `tokenMeter.measure(session).surfaceTokens` — heuristic surface-only
 *    estimate (pure conversation messages, no fixed overhead). Falls back
 *    when sessionProjections is unavailable or has no provider anchor yet.
 * 3. `defaultCountTokens` character heuristic — last resort for tests and
 *    minimal hosts that lack the token-meter service.
 */
export function resolveTokenCount(agent: Agent, coreMessages: CoreMessage[]): number {
  // 1. Prefer sessionProjections.contextPressure.projectedTokens (matches UI).
  const projections = agent.ctx?.get?.('sessionProjections') as ProjectionProbe | undefined
  const projected = projectionValues(projections, agent.session)?.values?.contextPressure?.projectedTokens
  if (typeof projected === 'number' && projected > 0) return projected

  // 2. Fallback to tokenMeter surfaceTokens (heuristic, no fixed overhead).
  const meter = agent.ctx?.get?.('tokenMeter') as
    | { measure?: (session: unknown) => { surfaceTokens?: number } }
    | undefined
  const surface = meter?.measure?.(agent.session)?.surfaceTokens
  if (typeof surface === 'number' && surface > 0) return surface

  // 3. Last resort: character heuristic.
  return coreMessages.reduce((sum, message) => sum + defaultCountTokens(message.text ?? ''), 0)
}

/** Range-row suffix naming the image/file blocks a span carries, so the model
 * does not read "~0 tokens" as "nothing to reclaim" for a picture-heavy span.
 * Counts, not prices: the price sits in the token column. */
function mediaSuffixOf(range: SeqCompressibleRange): string {
  if (range.images === 0 && range.files === 0) return ''
  const parts: string[] = []
  if (range.images > 0) parts.push(`+${range.images} image${range.images === 1 ? '' : 's'}`)
  if (range.files > 0) parts.push(`+${range.files} file${range.files === 1 ? '' : 's'}`)
  // ` | ` is the separator the same row already uses for the tool/text share
  // column (`[tool X% | text Y%]`); a comma inside the bracket reads as prose.
  return ` [${parts.join(' | ')}]`
}

/**
 * Lazy per-seq media price. The FIRST lookup triggers one meter measurement, so
 * the range walk only asks about seqs that really carry an attachment — a
 * media-free session never pays for the measurement (issue #117, issue #110).
 * Exported for the context-overflow recovery path, which ranks ranges with the
 * same vocabulary as the nudge table.
 */
export function meterMediaPriceResolver(
  agent: Agent,
  session: import('@deepseek-ai/dsh-session').Session,
): MediaPriceOf {
  let prices: ReadonlyMap<number, number> | null = null
  return (seq: number) => {
    if (prices === null) prices = mediaPriceViaMeter(session, agent.ctx)
    return prices.get(seq) ?? 0
  }
}

/**
 * Choose the rows shown in a range table: at most `limit` rows, preferring
 * the spans with the most reclaimable tokens. An early cluster of tiny
 * fragments must not fill all six rows and hide a large, expensive span later
 * in the surface. The chosen rows are re-sorted oldest-first so the table
 * still reads front-to-back and remains usable as-is.
 */
export function selectRangeRows(
  ranges: readonly SeqCompressibleRange[],
  limit = 6,
): SeqCompressibleRange[] {
  if (ranges.length <= limit) return [...ranges]
  return [...ranges]
    .sort((a, b) => b.tokens - a.tokens || a.start - b.start || a.end - b.end)
    .slice(0, limit)
    .sort((a, b) => a.start - b.start)
}

/** Range-table title; when rows are truncated, say so (`shown of total`). */
export function rangeTableTitle(
  total: number,
  shown: number,
  prompts: ResolvedPrompts = DEFAULT_PROMPTS,
): string {
  return renderTemplate(prompts.rangeTable.title, {
    count: total > shown ? `${shown} of ${total}` : total,
  })
}

/** Render range rows with the same seq/token/media columns as the nudge table. */
export function renderRangeLines(
  ranges: readonly SeqCompressibleRange[],
  prompts: ResolvedPrompts = DEFAULT_PROMPTS,
): string[] {
  return ranges.map((range) =>
    renderTemplate(prompts.rangeTable.line, {
      start: range.start,
      end: range.end,
      count: range.count,
      tokens: range.tokens,
      toolPct: range.toolPct,
      textPct: 100 - range.toolPct,
      media: mediaSuffixOf(range),
    }),
  )
}

/**
 * Render the compressible-range table as seq refs for the model.
 *
 * The spans are the kernel's own (`compressibleRanges`, translated to surface
 * seqs) with the host guards applied on top — see buildCompressibleSeqRanges.
 * This function used to self-compute them from the surface as a labeled
 * `UPSTREAM:` workaround for kernel ref-map drift; that drift is fixed upstream
 * (acp-kernel #207) and the workaround is gone (rule 11).
 */
export function rangeTable(
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts = DEFAULT_PROMPTS,
  mediaPriceOf?: MediaPriceOf,
): string {
  const all = buildCompressibleSeqRanges(
    session,
    kernelView,
    mediaPriceOf === undefined ? {} : { mediaPriceOf },
  )
  const ranges = selectRangeRows(all, 6)
  // 零范围:整块省略(保留现状的提前返回与 nudge 尾部 '\n')。
  if (ranges.length === 0) return ''
  const lines = renderRangeLines(ranges, prompts)
  return [
    // 前导空串元素产生 nudge 中范围表前的唯一空行(§4:parts 层不再加分隔)。
    '',
    renderTemplate(prompts.rangeTable.header, { surface: surfaceSummary(session) }),
    rangeTableTitle(all.length, ranges.length, prompts),
    ...lines,
    prompts.rangeTable.footer,
  ].join('\n')
}

/**
 * The token count driving pressure decisions. Prefer `resolveTokenCount` which
 * uses `sessionProjections.contextPressure.projectedTokens` (matches the UI's
 * context-occupancy display, including fixed overhead). Falls back to
 * `tokenMeter.measure(session).surfaceTokens`, then `defaultCountTokens`
 * character heuristic for tests and minimal hosts.
 */
function measuredTokenCount(agent: Agent, coreMessages: CoreMessage[]): number {
  return resolveTokenCount(agent, coreMessages)
}

/**
 * Compute a SURFACE-ONLY context breakdown for display, aligned with
 * `acp_status` (kernel `buildStatusReport`/`renderOverview`).
 *
 * The kernel's own `computeContextBreakdown` (which the nudge text renders)
 * walks the message array it is fed — and `buildNudge` feeds it the FULL log
 * (`allLogMessages`, needed so T2/T3 distillation can anchor every block). So
 * a session with compressed blocks reports HISTORICAL totals there: every
 * original tool/text message already absorbed into a block is counted again,
 * e.g. `85.2K tool` for ~8.5K of live tool context. `acp_status` instead feeds
 * `buildStatusReport` the VISIBLE surface + active-block summaries, so its
 * breakdown reads the true current context. This function reproduces that
 * visible-surface reality for the nudge line so the two tools agree.
 *
 * Classification replicates kernel `computeContextBreakdown` (tool-call/
 * tool-result → tool, `system` role → system, `` code `` fence in text →
 * code, else text) EXCEPT summaries: kernel detects summaries by a
 * `[Compressed conversation section]` text prefix, which never matches a DSH
 * checkpoint node (our summary is the plain summary + `compactCheckpointSource`
 * source marker). We instead count active-block summaries directly from kernel
 * state (same source `buildStatusReport` uses), and the caller must exclude
 * checkpoint summary nodes from `messages` (they are not in any block's
 * `effectiveMessageIds` and would double-count — mirror of acp_status's
 * `isCheckpointNode` exclusion).
 */
export function computeSurfaceBreakdown(
  state: CompressionState,
  messages: readonly CoreMessage[],
  total: number,
  growth: number,
): ContextBreakdown {
  let system = 0
  let tool = 0
  let code = 0
  let text = 0
  for (const message of messages) {
    const tokens = defaultCountTokens(message.text ?? '')
    if (message.contentType === 'tool-call' || message.contentType === 'tool-result') {
      tool += tokens
    } else if (message.role === 'system') {
      system += tokens
    } else if ((message.text ?? '').includes('```')) {
      code += tokens
    } else {
      text += tokens
    }
  }
  let summaries = 0
  for (const block of state.blocks) {
    if (block.active) summaries += defaultCountTokens(block.summary)
  }
  return { system, tool, summaries, code, text, total, growth }
}

/**
 * Max emergency nudge injections within a single user turn. Bounds the
 * positive-feedback loop where an unrelieved ≥emergency-threshold pressure
 * re-injects a durable emergency nudge on every pre-step forever (issue #108).
 * Mirrors billion-context-pi commit 414acd1 (cap emergency nudge injections per
 * user turn). Normal-pressure nudges remain limited to one per turn regardless.
 */
export const EMERGENCY_NUDGE_MAX_PER_TURN = 3
/** Shared budget across normal and emergency nudges for one user turn. */
export const NUDGE_MAX_PER_TURN = EMERGENCY_NUDGE_MAX_PER_TURN
/** Minimum step gap between two injected nudges in the same user turn (0 = no step info). */
export const NUDGE_MIN_STEP_GAP = 2
/** Unified per-session nudge budget: turn, total count, last step, and normal-nudge turn. */
export interface NudgeBudgetState {
  turn: number
  count: number
  lastStep: number
  normalTurn: number
}
/** Why a kernel-requested nudge was suppressed by the unified budget. */
export type NudgeSuppression = 'turn-budget' | 'step-gap' | 'normal-turn'

/**
 * Decide and build one nudge message for the agent's next pre-step. Returns
 * null when the kernel recommends no nudge or the per-turn budget is spent:
 * normal-pressure nudges fire at most once per user turn, and emergency nudges
 * are capped at {@link EMERGENCY_NUDGE_MAX_PER_TURN} per user turn so an
 * unrelieved ≥threshold pressure cannot re-inject a durable nudge on every
 * pre-step forever (issue #108). Also advances the in-memory kernel state (ref
 * assignment) so the compress tool can resolve seq → mNNNNN refs.
 *
 * `onEmergencyCapHit` (optional) fires when the kernel still wants an
 * emergency nudge but the per-turn budget is spent — the host uses it to log
 * why the model stops receiving nudges (issue #108 review).
 */
export function buildNudge(
  agent: Agent,
  env: NudgeEnvironment,
  nudgeBudgets: Map<string, NudgeBudgetState>,
  onSuppressed?: (reason: NudgeSuppression) => void,
  incomingTokens = 0,
  position?: { readonly turn?: number; readonly step?: number },
): NudgeOutcome | null {
  const session = agent.session
  const state = env.store.stateFor(session)
  // Full log for the kernel (so block anchors survive — see handleCompress);
  // the measured token count stays a SURFACE measurement.
  const coreMessages = allLogMessages(session)
  const surfaceEvents = surfaceEventsOf(session)
  const surfaceMessages = eventsToCoreMessages(surfaceEvents)
  // The claimed user messages of THIS step are not committed to the session
  // yet, so every projection/anchor below still prices the PREVIOUS surface.
  // A 100 KB fill prompt is ~50k tokens: without it the nudge fires one step
  // late and the request that carries the nudge is already over budget.
  const tokenCount = measuredTokenCount(agent, surfaceMessages) + incomingTokens
  const config = kernelConfigFor(env)
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount })
  env.store.set(session, turn.state)

  const nudge = turn.nudge
  if (nudge === undefined || !nudge.shouldInject) return null
  // Media-bearing spans are invisible to every text estimator, so their price
  // comes from the host meter. Lazily: a media-free session never pays for a
  // measurement (meterMediaPriceResolver only measures on first lookup).
  const mediaPriceOf = meterMediaPriceResolver(agent, session)
  // The kernel computed `contextBreakdown` from the FULL log (allLogMessages),
  // so after any compression it reports HISTORICAL totals (a huge `tool` that
  // is really the compressed-away originals). Override it with the visible
  // surface + active-block summaries so the nudge line matches acp_status
  // (which renders from `buildStatusReport` over the surface). Checkpoint
  // summary nodes are excluded (they are not in any block's effectiveMessageIds
  // and would double-count) — the same exclusion acp_status applies. The
  // breakdown is display-only and never drives injection, so this override is
  // safe for the decision path.
  const statusMessages = eventsToCoreMessages(
    surfaceEvents.filter((event) => isCheckpointNode(event) === false),
  )
  nudge.contextBreakdown = computeSurfaceBreakdown(turn.state, statusMessages, tokenCount, nudge.contextBreakdown?.growth ?? 0)
  const emergency = nudge.breakdown?.emergencyOverride === 1

  const turnNumber = position?.turn ?? findOpenTurn(sessionEventsOf(session)) ?? 0
  const stepNumber = position?.step ?? 0
  // Unified budget across normal and emergency nudges (issue #108 plus the
  // 0.3.4 audit): one turn allows at most NUDGE_MAX_PER_TURN injections total,
  // normal pressure still at most once, and successive injections need at
  // least NUDGE_MIN_STEP_GAP steps between them. The old independent 1 + 3
  // counters allowed four nudges in a single user turn with no spacing.
  let budget = nudgeBudgets.get(session.id)
  if (budget === undefined || budget.turn !== turnNumber) {
    budget = { turn: turnNumber, count: 0, lastStep: Number.NEGATIVE_INFINITY, normalTurn: -1 }
    nudgeBudgets.set(session.id, budget)
  }
  if (!emergency && budget.normalTurn === turnNumber) {
    onSuppressed?.('normal-turn')
    return null
  }
  if (budget.count >= NUDGE_MAX_PER_TURN) {
    onSuppressed?.('turn-budget')
    return null
  }
  if (stepNumber > 0 && Number.isFinite(budget.lastStep) && stepNumber - budget.lastStep < NUDGE_MIN_STEP_GAP) {
    onSuppressed?.('step-gap')
    return null
  }

  const kernelView: KernelRangeView = { ranges: nudge.compressibleRanges ?? [], refs: turn.state.messageRefs }
  const text = buildNudgeText(
    nudge,
    emergency,
    session,
    kernelView,
    DEFAULT_PROMPTS,
    mediaPriceOf,
  )
  budget.count += 1
  budget.lastStep = stepNumber > 0 ? stepNumber : Number.NEGATIVE_INFINITY
  if (!emergency) budget.normalTurn = turnNumber
  // Producer metadata is durable but NOT model-facing (the model sees only
  // `content`): the UI can show which engine, turn, step and active bN set
  // produced each nudge without spending prompt tokens.
  const activeBlocks = turn.state.blocks.filter((block) => block.active).map((block) => block.blockId)
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    // V4 producer kind (issue #163): DSH ≥0.1.7's V4 admission rejects the
    // legacy wrapper shape `{ kind: 'plugin', plugin: … }` outright (a wedged
    // batch fails the NEXT turn with "format v4 message requires a
    // producer-owned source kind"). `plugin:<name>` is exactly what the host's
    // own V3→V4 migration emits for unregistered plugins, and DSH 0.1.5
    // sessions accept it too (probe-verified), so no version gate is needed.
    source: {
      kind: 'plugin:acp-nudge',
      engine: 'dsh-native-billion-context',
      turn: turnNumber,
      step: stepNumber,
      mode: emergency ? 'emergency' : 'normal',
      activeBlocks,
    } as never,
  })
  const ranges = buildCompressibleSeqRanges(session, kernelView, {
    preserveRecent: 5,
    mediaPriceOf: meterMediaPriceResolver(agent, session),
  })
  return { message, emergency, ranges }
}

/**
 * Render the nudge message text. DEFAULT (no `config.prompts.nudge` override)
 * calls the kernel's own `renderNudgeText` — EFFICIENCY_NOTE/EMERGENCY_HEADER,
 * context breakdown, HOW_TO_COMPRESS_RULES, tier rules, and the batch tip all
 * come from acp-kernel verbatim (the kernel-alignment principle). Only the
 * ref-ID-oriented segments are replaced with our seq-based equivalents,
 * because DSH has no `<acp>` ref tags:
 * - `rangesStr` (mNNNNN refs) → the surface-seq range table;
 * - the emergency JSON example (startId/endId) → a seq example;
 * - the tier trigger block (block ids bN) → our tier line with surface seqs.
 * When a host overrides any `prompts.nudge` slot, the template path is used so
 * `config.prompts` keeps full control (custom copy wins over kernel defaults).
 */
export function buildNudgeText(
  nudge: NudgeDecision,
  _emergency: boolean,
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts = DEFAULT_PROMPTS,
  mediaPriceOf?: MediaPriceOf,
): string {
  // The kernel renderer speaks mNNNNN (ranges, active-block map, batch tip).
  // DSH's model only knows surface seqs and bN. Worse, a kernel range can map
  // to a seq that has since left the surface (stale after folding); rendering
  // that range at all is what leaks an unresolvable m dialect. Strip every
  // kernel ref-bearing section BEFORE rendering, so the only range text the
  // renderer can emit is its ref-free "no specific ranges" notice; the seq
  // table below replaces that notice when one or more live ranges exist.
  const rendered = renderNudgeText(seqDialectNudge(nudge))
  return adaptKernelNudgeToSeq(rendered.text, nudge, session, kernelView, prompts, mediaPriceOf)
}

/** A render input with no kernel-ref fields: ranges and block spans are mNNNNN-only. */
function seqDialectNudge(nudge: NudgeDecision): NudgeDecision {
  return {
    ...nudge,
    compressibleRanges: [],
    protectedRanges: [],
    activeBlockSpans: [],
  }
}

/**
 * Take the kernel-rendered nudge text and replace its ref-ID-oriented segments
 * with our surface-seq equivalents.
 *
 * The slim step (`stripNudgeGuidance`) runs first: it removes the philosophy,
 * HOW_TO_COMPRESS_RULES and tier-2/3 rule blocks, because they already live in
 * the system prompt and the tool descriptions — repeating them in every nudge
 * only re-billed the same text. What stays kernel-verbatim: the frame, the
 * context breakdown, the tier line and the batch tip.
 *
 * Only the ref-ID-oriented segments are replaced with our seq-based
 * equivalents, because DSH has no `<acp>` ref tags:
 */
function adaptKernelNudgeToSeq(
  text: string,
  nudge: NudgeDecision,
  session: import('@deepseek-ai/dsh-session').Session,
  kernelView: KernelRangeView,
  prompts: ResolvedPrompts,
  mediaPriceOf?: MediaPriceOf,
): string {
  // Remove the guidance blocks that now live in the system prompt, then adapt
  // the remaining sequence references.
  let out = stripNudgeGuidance(text)
  // Tier nudges: replace the kernel trigger block (block ids bN) with our tier
  // line carrying surface seqs. The kernel's TIER2/3 rule blocks were already
  // removed by stripNudgeGuidance above — those rules live in the system prompt.
  if ((nudge.tier === 2 || nudge.tier === 3) && (nudge.tierTargetBlocks?.length ?? 0) > 0) {
    out = replaceTierTrigger(out, nudge, session, prompts)
  } else if (out.includes('"startId"')) {
    // Emergency nudges: replace the ref-ID JSON example with a seq example.
    out = replaceEmergencyExample(out)
  }
  // Replace the renderer's ref-free "no specific ranges" notice with the
  // surface-seq table when live ranges exist. With none, the kernel notice is
  // already ref-free and stays; no mNNNNN can reach the model.
  const seqTable = rangeTable(session, kernelView, prompts, mediaPriceOf)
  const hasRangeTable = seqTable !== ''
  if (hasRangeTable) out = replaceRangesStr(out, seqTable)
  out = insertContentFormNote(out, hasRangeTable)
  if (!hasRangeTable) {
    // No live raw range this turn: never leave the model guessing old seqs.
    // Active bN blocks ARE valid distillation targets, so name only those.
    const active = activeBlockGuide(session)
    if (active !== '') out = `${out.trimEnd()}\n\n${active}`
  }
  return out
}

/**
 * The kernel's batch tip advertises TWO content forms — the array form and a
 * plain string holding `mNNNNN–mNNNNN` range headers. Neither part is valid
 * in this adapter: the schema takes the array form only and the model speaks
 * surface seqs, never m refs. Replace the whole tip (not just prepend a note
 * in front of it), otherwise the closing paragraph itself leaks m ranges.
 */
const CONTENT_FORM_NOTE =
  'Note: this tool takes the array form only — compress({ content: [{ startSeq, endSeq, summary, facts }] }) using live surface seqs; a plain-string content is rejected.'
const SEQ_BATCH_TIP =
  '\u{1F4A1} If you compress, fold the ranges you keep in ONE call — pass multiple content entries (`content: [{...}, {...}]`), each using startSeq/endSeq from the surface range table above. Use surface seqs (or an active bN for tier distillation), never kernel-internal message refs; a plain-string content is rejected.'
const NO_RANGE_BATCH_TIP =
  '\u{1F4A1} If you compress, fold the ranges you keep in ONE call — pass multiple content entries (`content: [{...}, {...}]`), each using seqs that are still live on the current surface. No range table is offered this turn — do not retry ranges that were already folded; a plain-string content is rejected.'

/** Replace the kernel's m-dialect closing tip with the seq-only form (no tip → text unchanged). */
function insertContentFormNote(text: string, hasRangeTable: boolean): string {
  const tipAt = text.lastIndexOf('\n\n\u{1F4A1} ')
  if (tipAt === -1) return text
  const tip = hasRangeTable ? SEQ_BATCH_TIP : NO_RANGE_BATCH_TIP
  return text.slice(0, tipAt) + '\n\n' + CONTENT_FORM_NOTE + '\n\n' + tip
}

/** Compact list of active bN distillation targets (no raw ranges, no m refs). */
function activeBlockGuide(session: import('@deepseek-ai/dsh-session').Session): string {
  const nodes = session.surface.nodes
  const blocks = blockRegistry(session).filter((entry) => (
    entry.active && entry.summarySeq !== null && nodes.includes(entry.summarySeq as never)
  ))
  if (blocks.length === 0) return ''
  const shown = blocks.slice(0, 8)
  const items = shown.map((entry) => {
    const covered = expandShadowedSeqs(session, entry.blockId)
    const range = covered.length === 0 ? `seq ${entry.summarySeq}` : `covers seq ${covered[0]}..${covered[covered.length - 1]}`
    return `${entry.kernelBlockId} (tier ${entry.tier}, ${range})`
  })
  const more = blocks.length > shown.length ? ` +${blocks.length - shown.length} more` : ''
  const first = shown[0]!.kernelBlockId
  return `Distillable active blocks (live bN targets only — their old raw seqs are already folded): ${items.join(', ')}${more}. To distill one, call compress({ content: [{ startSeq: "${first}", endSeq: "${first}", summary, facts }] }) or name an active bN from a checkpoint/search result.`
}

/** Replace the kernel rangesStr segment (`Compressible ranges (N, oldest first):…`) with our seq table. */
function replaceRangesStr(text: string, seqTable: string): string {
  const match = text.match(/\n\n(?:Compressible ranges \(|\[No specific ranges detected)/)
  if (!match) return text
  const start = match.index!
  const rest = text.slice(start + 2)
  const next = rest.match(/\n\n/)
  const end = next !== null ? start + 2 + next.index! : text.length
  const before = text.slice(0, start)
  const after = text.slice(end)
  // seqTable starts with '\n' (the range table's leading blank line), so
  // `before` + '\n' + seqTable yields one blank line before the table.
  return before + '\n' + seqTable + after
}

/** Replace the kernel tier trigger segment (`[TIER n …TRIGGER]…Example: compress(…)`) with our tier line. */
function replaceTierTrigger(
  text: string,
  nudge: NudgeDecision,
  session: import('@deepseek-ai/dsh-session').Session,
  prompts: ResolvedPrompts,
): string {
  const start = text.search(/\n\n(?:\[TIER \d|\[EMERGENCY — TIER \d)/)
  if (start === -1) return text
  const rest = text.slice(start + 2)
  const next = rest.match(/\n\nHOW TO COMPRESS/)
  const end = next !== null ? start + 2 + next.index! : text.length
  const targets = nudge.tierTargetBlocks!
  const summarySeqs = targets
    .map((block) => summarySeqOfKernelBlock(session, block.blockId))
    .filter((seq): seq is number => seq != null)
    .sort((a, b) => a - b)
  const pending = nudge.tier === 2 ? nudge.breakdown?.pendingT2 : nudge.breakdown?.pendingT3
  const tokens = typeof pending === 'number' ? pending : 0
  const tierValue = nudge.tier === null ? 2 : nudge.tier
  const tierLine = renderTemplate(prompts.nudge.tier, {
    tier: tierValue,
    count: targets.length,
    prevTier: tierValue - 1,
    tokens,
    seqs: summarySeqs.join(', '),
    firstSeq: summarySeqs[0] ?? 'n/a',
    lastSeq: summarySeqs[summarySeqs.length - 1] ?? 'n/a',
  })
  return text.slice(0, start) + '\n\n' + tierLine + text.slice(end)
}

/** Replace the kernel emergency JSON example (startId/endId) with a seq example. */
function replaceEmergencyExample(text: string): string {
  const start = text.search(/\n\n\{ "topic":/)
  if (start === -1) return text
  const rest = text.slice(start + 2)
  const next = rest.match(/\n\nCompressible ranges |\n\n\[No specific/)
  const end = next !== null ? start + 2 + next.index! : text.length
  return text.slice(0, start)
    + '\n\ncompress({ content: [{ startSeq, endSeq, summary }] }) — use the seqs from the range table above.'
    + text.slice(end)
}
