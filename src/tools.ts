/**
 * Model-facing tools: compress / decompress / search_context / grep_context,
 * registered through `ctx.tools` (defineTool).
 *
 * compress is the heart of ACP: the model writes the summary and the tool
 * lands it as a durable surface replacement (no second LLM summarization
 * call). decompress recovers shadowed content read-only from the log (DSH
 * keeps the originals — V5). search_context scores blocks rebuilt from the
 * log. grep_context scans folded messages with regex/literals. Slash commands
 * (`/acp`, `/acp-cache`) expose status and cache reports outside the model
 * tool surface.
 * @module dsh-native-billion-context/tools
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { defineTool, ToolArgsError, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildStatusReport, defaultCountTokens, searchBlocks, type CompressionCore, type MessageRole, type SearchDoc } from 'acp-kernel'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { AcpStateStore } from './state.ts'
import { kernelConfigFor, type KernelConfigInput } from './config.ts'
import { meterMediaPriceResolver, rangeTableTitle, renderRangeLines, resolveTokenCount, selectRangeRows } from './nudge.ts'
import { routeFor, type AcpWindow } from './window.ts'
import {
  AlreadyCompressedRangeError,
  blockIdOfKernelRef,
  blockRefForSummarySeq,
  blockRegistry,
  buildCompressibleSeqRanges,
  compactionIdsOfKernelBlocks,
  expandShadowedSeqs,
  guardedSurfaceSeqsOf,
  isExactSurfaceSpan,
  rebuildBlockLedger,
  resolveSurfaceRange,
  runCompactionTransaction,
  hostPriceSummary,
  liveCheckpointCarriersInSpan,
  orphanedSurfaceToolSeqs,
  shadowedSeqsOf,
  stripOrphanedSurfaceToolMessages,
  summarySeqOfKernelBlock,
  openToolCallIds,
  sliceDecompressPage,
  surfaceSummary,
  DEFAULT_DECOMPRESS_PAGE,
  DEFAULT_DECOMPRESS_PAGE_CHARS,
  type KernelRangeView,
  type ResolvedSurfaceRange,
} from './region.ts'
import { allLogMessages, attachmentsOfEvent, buildToolCallIndex, eventsToCoreMessages, extractEventText, isAgentInstructionsRow, isCheckpointNode, isRealUserTurn, isSkillCatalogRow, mediaBlocksOfSeqs, surfaceEventsOf, toolCallsOf } from './messages.ts'
import { shadowedTokensViaMeter } from './host-tokens.ts'
import { eventAtOf, sessionEventsOf } from './session-events.ts'
import { DEFAULT_PROMPTS } from './prompts.ts'
import { deriveBlockAnchor, joinBlockAnchors, normalizeBlockAnchor } from './block-ledger.ts'

export interface ToolEnvironment extends KernelConfigInput {
  readonly kernel: CompressionCore
  readonly store: AcpStateStore
  /** Resolve the effective context window for an agent (optional: status falls back to modelContextLimit). */
  readonly windowFor?: (agent: Agent) => Promise<AcpWindow>
  /**
   * Call ids of compress invocations that created a durable block. The engine
   * listens for the matching `tool/result` and hides the call/result pair from
   * the surface, preventing the compaction summary from sitting between them
   * (strict providers reject that sequence with HTTP 400).
   */
  readonly compressCallIdsToHide?: Set<string>
  /** Fold all currently eligible history into a compiled checkpoint (the
   *  `absorb` tool). Returns the folded seq list, or null when nothing is
   *  foldable. Wired by the engine to its foldLargest path. */
  readonly foldNow?: (agent: Agent, signal: AbortSignal) => Promise<{ shadowedSeqs: number[]; summarySeq?: number } | null>
}


interface TextOutput {
  text: string
}

function textOutput(): {
  schema: { type: 'object'; properties: { text: { type: 'string' } }; additionalProperties: boolean }
  render: (args: unknown, value: TextOutput) => import('@deepseek-ai/dsh-llm').ContentBlock[]
} {
  return {
    schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  }
}

function mediaOutput() {
  return {
    schema: {
      type: 'object' as const,
      properties: {
        text: { type: 'string' as const },
        media: { type: 'array' as const, items: { type: 'object' as const, additionalProperties: true } },
      },
      additionalProperties: false,
    },
    render: (_args: unknown, value: { text?: string; media?: Array<Record<string, never>> }) => {
      const blocks: import('@deepseek-ai/dsh-llm').ContentBlock[] = value.text === undefined ? [] : [{ type: 'text', text: value.text }]
      for (const block of value.media ?? []) blocks.push(block as unknown as import('@deepseek-ai/dsh-llm').ContentBlock)
      return blocks
    },
  }
}

function requireAgent(exec: ToolRunContext): Agent {
  if (exec.agent === undefined) {
    throw new Error('dsh-native-billion-context: tool requires an agent execution context')
  }
  return exec.agent
}

/**
 * Resolve the effective context window for a tool or command run: probe the
 * agent's real window via `windowFor` when provided, otherwise fall back to
 * the environment's `modelContextLimit`. Shared by the compress and
 * acp_status tool handlers so the resolution logic
 * lives in exactly one place (issue #63 — the tools used the 128K fallback
 * for pressure decisions even when auto-detection had found a larger window).
 */
export async function resolveEffectiveWindow(env: ToolEnvironment, agent: Agent): Promise<AcpWindow> {
  return env.windowFor === undefined
    ? { limit: env.modelContextLimit, source: 'explicit' as const }
    : await env.windowFor(agent)
}

export const compressParameters = {
  // Tolerated wrapped-arguments form: some models emit
  // `{ "arguments": "{\"content\": [...]}" }` (double-nested) or
  // `{ "arguments": { "content": [...] } }` instead of the unwrapped
  // `{ "content": [...] }`. The old DSH validator surfaced this as
  // `invalid arguments: "arguments" must be an object` and the model retried
  // forever. `arguments` is accepted as an optional JSON node so the wrapped
  // shape passes schema validation; `handleCompress` unwraps it and falls back
  // to a clear runtime error when neither form carries content. `content` is
  // intentionally NOT `required: true` — a required property would reject the
  // wrapped shape before `handleCompress` can see it. The tool description
  // still tells the model content is mandatory.
  //
  // The items fields are the opposite case: startSeq/endSeq/summary MUST be
  // `required: true`. Without that, a model call that omits `summary` (only
  // startSeq/endSeq/topic present) passed schema validation and failed late
  // inside the kernel with "Summary is empty" — and live sessions showed the
  // model retrying the identical broken call in a loop. With the fields
  // required, the same call is rejected at the schema gate with
  // `missing required property "content[0].summary"`, which tells the model
  // exactly which field to add (same pattern as decompress's required
  // blockId / search_context's required query).
  arguments: { type: 'json', description: 'Tolerated wrapped-arguments form (model-generated); unwrapped in handleCompress. Prefer passing content directly.' },
  preview: { type: 'boolean' as const, description: 'Read-only mode. true without content reports the current context breakdown, nudge status, active blocks/checkpoint seqs and compressible ranges; true with content validates ranges and estimates reclaimed tokens without writing. Omit or false to compress.' },
  topic: { type: 'string' as const, description: 'Fallback topic for entries without their own.' },
  content: {
    type: 'array' as const,
    description: 'One or more ranges to compress, each with startSeq/endSeq boundaries (surface seqs) plus a dense summary and facts. Required — pass it directly, not wrapped in an arguments key.',
    items: {
      type: 'object' as const,
      properties: {
        startSeq: {
          required: true,
          oneOf: [
            { type: 'integer' as const, description: 'First surface seq of the range.' },
            { type: 'string' as const, description: 'Seq as text; a trailing #callId fragment is ignored. Also accepts a kernel block id ("b1") — a block id resolves to that block\'s checkpoint seq, which makes the fold a tier 2/3 distillation.' },
          ],
        },
        endSeq: {
          required: true,
          oneOf: [
            { type: 'integer' as const, description: 'Inclusive last surface seq of the range.' },
            { type: 'string' as const, description: 'Seq as text; a trailing #callId fragment is ignored. Also accepts a kernel block id ("b3") — for a multi-block condense name the LAST block id (tier 3).' },
          ],
        },
        summary: { type: 'string' as const, required: true, description: 'Self-contained summary of the span (min 50 characters), scannable and plain unicode. Put exact verbatim details in the required facts field; the engine appends them as the trailing FACTS: section.' },
        facts: { type: 'string' as const, required: true, description: 'Verbatim index for this range: one line per exact detail from the span that later work may need; write "none" when none exist. The engine appends it as the trailing FACTS: section.' },
        topic: { type: 'string' as const, description: 'Short label (3-5 words) for this range.' },
        anchor: {
          type: 'string' as const,
          description: 'Optional sticky anchor (~200-300 tokens, one bounded line): the outcome, open items and exact identifiers from this range that MUST stay visible when a later rollup takes this block in. Inlined under this child in a rollup checkpoint.',
        },
        // Verified readings are declared here because `additionalProperties:
        // false` rejects any field the schema does not list. The structured
        // outcomes are stored on the compaction event, so later steps need not
        // re-run checks.
        verifiedReadings: {
          type: 'array' as const,
          items: { type: 'string' as const },
          description: 'Optional: outcomes already verified before this compression. Stored structurally on the compaction/summary event and recovered by verifiedReadingsOf, so later steps need not re-run those checks.',
        },
      },
      additionalProperties: false,
    },
  },
} as const

/** Normalize a seq arg: number, "295", or "295#call_00_xxx" → 295. */
function parseSeq(value: number | string): number {
  const text = String(value).split('#')[0]!.trim()
  const seq = Number(text)
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`dsh-native-billion-context: invalid seq "${String(value)}" — use a surface seq like 295`)
  }
  return seq
}

/**
 * Match a drilldown mN ref: "m00306" / "m306" (kernel `refToIndex` semantics,
 * `m0*(\d{1,7})`), tolerating a trailing `#callId` fragment (symmetric with
 * `parseSeq`'s `#` handling). Returns the ref index, or null for non-mN input.
 *
 * The width AND the bound mirror the kernel's `REF_PATTERN` / `MAX_INDEX`
 * (0.0.101: `\d{1,7}` and `9999999`; through 0.0.63 both were 5 digits /
 * `99999`). They must be re-checked on every kernel bump (AGENTS.md §4b): a
 * session numbers refs upward and never reuses one, so once it outgrows the
 * old width the kernel keeps handing out `m100000`+ — and a host parser capped
 * at 5 digits rejects acp_status's OWN rows as "not a ref", in exactly the long
 * sessions a ref-width bump exists to rescue. `tests/tools.test.ts` round-trips
 * the kernel's `indexToRef` boundaries, so a future widening turns that test
 * red instead of degrading silently.
 */
const MN_RE = /^m0*(\d{1,7})(?:#.*)?$/i

/** Exported so the ref-width contract test can pin it without a 100K-message fixture. */
export function mnRefIndex(value: string): number | null {
  const match = MN_RE.exec(value.trim())
  if (match === null) return null
  const index = Number(match[1])
  return index >= 1 && index <= 9999999 ? index : null
}

/**
 * Resolve a compress boundary arg to a surface seq. Accepts:
 *  - a bare surface seq (number, "295", "295#call_00_x" — `parseSeq`);
 *  - a drilldown mN ref ("m00306" / "m306") — reverse-mapped via the CURRENT
 *    turn's `messageRefs.byRef` (CoreMessage.id = seq or "seq#callId" → split
 *    on "#"). Unknown mN (never assigned on the current surface) fails with
 *    guidance; a valid mN whose span was already compressed falls through to
 *    the existing recover-stale / already-compressed semantics (rule 7);
 *  - a kernel block ref ("b1") — the id `acp_status` prints per active block and
 *    `decompress` already accepts — resolved to that block's checkpoint seq
 *    (`summarySeqOfKernelBlock`). Naming the checkpoint node is what makes the
 *    fold a tier 2/3 distillation: the resolver then sees the edge ON the
 *    carrier, `blockRefForSummarySeq` hands the kernel the block ref back, and
 *    `liveCheckpointCarriersInSpan`'s guard stands down (that guard exists to
 *    refuse a PLAIN seq range swallowing a live carrier). Before this, the
 *    reject note's own advice — "distill it with the block ids" — led to
 *    `invalid seq "b1"`, i.e. the tool told the model to make a call no parser
 *    accepted. A block id that is not an ACTIVE block (superseded, or never
 *    existed) fails with guidance.
 * `byRef` MUST come from `turn.state.messageRefs` (after `processTurn`), not
 * the persisted store state: acp_status's turn is never persisted, so mN refs
 * shown in a drilldown (including refs for messages that arrived since the
 * last nudge/compress) only exist on the current turn's ref map — a lookup
 * against the stored state would report a false "unknown mN" and dead-loop
 * the model between acp_status and compress.
 */
function parseBoundary(value: number | string, byRef: Record<string, string>, session: Session): number {
  const text = String(value).trim()
  if (/^b\d+$/.test(text)) {
    const seq = summarySeqOfKernelBlock(session, text)
    if (seq === null) {
      throw new Error(
        `dsh-native-billion-context: block "${text}" is not a live active block — its checkpoint summary is not on the current surface `
        + '(use a live block id from a checkpoint pointer or search result; a block-id boundary distills that block, tier 2/3)',
      )
    }
    return seq
  }
  const index = mnRefIndex(text)
  if (index === null) return parseSeq(value)
  // Normalize to the kernel's padded key ("m00306") — byRef holds exact keys.
  const ref = `m${String(index).padStart(5, '0')}`
  const raw = byRef[ref]
  if (raw === undefined) {
    throw new Error(
      `dsh-native-billion-context: mN "${text}" not found on the current surface — use a current surface seq from the latest nudge range table (the surface may have moved)`,
    )
  }
  const seq = Number(String(raw).split('#')[0]!)
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(
      `dsh-native-billion-context: mN "${text}" maps to a non-seq id "${raw}" — use a current surface seq from the latest nudge range table`,
    )
  }
  return seq
}

interface CompressArgs {
  /** Tolerated wrapped-arguments form (model-generated double-nesting). */
  arguments?: string | { content?: CompressArgs['content']; preview?: boolean }
  preview?: boolean
  topic?: string
  content?: Array<{ startSeq: number | string; endSeq: number | string; summary: string; facts?: string; topic?: string; anchor?: string; verifiedReadings?: string[] }>
}

/**
 * Unwrap the tolerated wrapped-arguments forms back to the canonical shape:
 * `{ arguments: "{\"content\": [...]}" }` or `{ arguments: { content: [...] } }`
 * → `{ content: [...] }`. The direct `{ content: [...] }` / `{ preview: true }`
 * form passes through untouched. Returns null when no form carries content or
 * a preview flag (caller raises the missing-content error).
 */
function unwrapCompressArgs(args: CompressArgs): CompressArgs | null {
  if (args.arguments !== undefined) {
    let inner: unknown = args.arguments
    if (typeof inner === 'string') {
      try {
        inner = JSON.parse(inner)
      } catch {
        inner = undefined
      }
    }
    if (typeof inner === 'object' && inner !== null && !Array.isArray(inner)) {
      const content = (inner as { content?: unknown }).content
      const preview = (inner as { preview?: unknown }).preview
      if (content !== undefined || preview !== undefined) {
        return {
          ...args,
          ...(content === undefined ? {} : { content: content as CompressArgs['content'] }),
          ...(preview === undefined ? {} : { preview: preview as boolean }),
        }
      }
    }
  }
  if (args.content !== undefined || args.preview !== undefined) return args
  return null
}

/**
 * Peel the tolerated wrapped-arguments envelope `{ arguments: {…} }` that some
 * model channels emit for ANY tool — the same double-nesting that birthed
 * `unwrapCompressArgs` (live-verified on acp_status: a drilldown call arrived
 * as `{"arguments":{"scope":"compressed"}}` and was silently dropped, since
 * only compress unwrapped). The envelope may be an object or a JSON string;
 * inner keys win over outer duplicates. Args without an envelope pass through
 * untouched.
 */
function unwrapEnvelope<T extends object>(args: T): T {
  const envelope = (args as { arguments?: unknown }).arguments
  if (envelope === undefined) return args
  let inner: unknown = envelope
  if (typeof inner === 'string') {
    try {
      inner = JSON.parse(inner)
    } catch {
      return args
    }
  }
  if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) return args
  return { ...args, ...(inner as object) } as T
}

/**
 * Enforce the items-level `required` contract on the EFFECTIVE content, after
 * the wrapped-arguments envelope has been peeled. The DSH schema gate only
 * sees the model's top-level arguments object — when the call arrives wrapped
 * as `{ arguments: { content: [...] } }`, the top-level `content` property is
 * absent there (it lives inside the envelope), so the gate never checks the
 * items and a missing `summary`/`startSeq`/`endSeq` sailed through to the
 * kernel, which fails late with a field-less "Summary is empty" and sent live
 * sessions into a retry loop (the same failure mode the schema gate fix for
 * the direct form closed). Running the SAME check on the unwrapped content
 * closes that window for both forms, and produces the identical
 * `invalid arguments: missing required property "content[0].summary"` surface
 * by reusing the host's `ToolArgsError` instead of a hand-rolled format.
 * An empty/whitespace-only summary counts as missing (the kernel would
 * reject it anyway — fail early with the field name instead).
 */
export function validateContentItems(content: NonNullable<CompressArgs['content']>): void {
  const violations: string[] = []
  content.forEach((item, index) => {
    const path = `content[${index}]`
    if (item.startSeq === undefined) violations.push(`missing required property "${path}.startSeq"`)
    if (item.endSeq === undefined) violations.push(`missing required property "${path}.endSeq"`)
    if (typeof item.summary !== 'string' || item.summary.trim().length === 0) {
      violations.push(`missing required property "${path}.summary"`)
    }
    if (typeof item.facts !== 'string' || item.facts.trim().length === 0) {
      violations.push(`missing required property "${path}.facts"`)
    }
  })
  if (violations.length > 0) throw new ToolArgsError(violations)
}

/**
 * Append the structured `facts` field to the summary as a canonical trailing
 * `FACTS:` section, so every committed block carries the durable retrieval
 * index even if the free-text summary omitted it. Idempotent when the summary
 * already has a line-leading `FACTS:` heading. When `facts` is absent or blank,
 * writes `FACTS: none` rather than ever returning an unmarked summary.
 */
export function composeSummaryWithFacts(summary: string, facts?: string): string {
  if (/^FACTS:/im.test(summary)) return summary
  const trimmed = facts?.trim() ?? ''
  const cleanFacts = trimmed.replace(/^FACTS:\s*/i, '').trim()
  return `${summary.trimEnd()}\n\nFACTS:\n${cleanFacts.length > 0 ? cleanFacts : 'none'}`
}

/**
 * Pure gate helpers for the compress tool's CURRENT-instruction-row rejection.
 *
 * Decision history (issue #71 review): the first draft only WARNED when a
 * manual compress range swallowed a current injected row (F7), because the
 * compression is safe and self-healing. The owner reversed that during PR1
 * review: compressing a CURRENT row has NO legitimate outcome — the host
 * re-injects the newest AGENTS.md copy unconditionally the moment it leaves
 * the surface (presence gate, deepseek-harness
 * packages/context/agent-instructions/src/index.ts:137/:163), so the tokens
 * come straight back and the call is pure waste — and a hard reject keeps the
 * manual path consistent with the system-side GC's iron rule (PR2: never
 * clear a group's newest row). STALE copies stay compressible: removing them
 * while the newest stays visible is the actual cleanup and triggers no
 * re-injection. Skill-catalog rows joined the guard set for a DIFFERENT
 * reason (issue #185): they are not self-healing at all — the host resends
 * the catalog only when its digest changes, so a folded catalog stays gone
 * until the catalog actually changes. The range table
 * (buildCompressibleSeqRanges) never offers these rows, so the gate only fires
 * on hand-built ranges.
 *
 * `guardedRowsInSpan` is the overlap probe. It takes the POSITIONAL span the
 * transaction will actually shadow (`shadowedSeqsOf`), never a numeric
 * `start <= seq <= end` interval: the surface is locally non-monotonic after
 * earlier replacements (a checkpoint seq spliced ahead of older residual
 * nodes), so a tier-2 distill of two checkpoints can carry a CURRENT
 * instruction row numerically inside its edges while the sliced span excludes
 * it — the interval probe rejected exactly the call the nudge hands the model
 * Probing the slice also keeps guard and effect in
 * agreement: `shadowedSeqsOf` is what the transaction prices and
 * `assertProvenance` verifies.
 * `protectedRowRejectionNote` renders the rejection the model sees: it names
 * the offending seqs AND the compressible slices left in the span, so the model
 * can re-cut (or split into two calls) instead of retrying the same call.
 * `guardedSurfaceSeqsOf` supplies the protected set.
 */
export function guardedRowsInSpan(guarded: ReadonlySet<number>, shadowed: readonly number[]): number[] {
  const inSpan = new Set(shadowed)
  return [...guarded].filter((seq) => inSpan.has(seq)).sort((a, b) => a - b)
}

/**
 * Advisory note for a plain range that would fold a LIVE block's checkpoint
 * carrier (see `liveCheckpointCarriersInSpan`). Names the block ids the model
 * can use instead — a block-ref boundary is the call that legitimately folds
 * carriers (tier 2/3 distillation).
 */
export function liveCarrierRejectionNote(
  start: number,
  end: number,
  carriers: readonly { seq: number; kernelBlockId: string }[],
): string {
  const list = carriers.map((carrier) => `seq ${carrier.seq} (${carrier.kernelBlockId})`).join(', ')
  const first = carriers[0]!
  // Name the LAST carrier as the end edge too: a valid multi-carrier span is a
  // tier-3 condense, and suggesting `b1..b1` would silently distill only the
  // first parent.
  const last = carriers[carriers.length - 1]!
  return `  seqs ${start}..${end} rejected — checkpoint ${list} carries the visible summary of a still-active block, and a plain seq range never supersedes one. Distill it with the block ids instead (compress({ content: [{ startSeq: "${first.kernelBlockId}", endSeq: "${last.kernelBlockId}", summary, facts }] })), or cut the span around those seqs.`
}

/**
 * Reject a block-boundary span that also covers active blocks at a HIGHER tier
 * than the kernel will consume. Block-boundary distillation consumes only
 * blocks whose tier equals the lowest nested tier; the other carriers would
 * leave the surface while their kernel blocks stay active, leaving unnameable
 * active blocks in the nudge guide and dead bN targets for the model.
 */
function mixedTierCarrierRejectionNote(
  start: number,
  end: number,
  carriers: readonly { seq: number; kernelBlockId: string; tier: 1 | 2 | 3 }[],
  targetTier: 1 | 2 | 3,
): string {
  const kept = carriers.filter((carrier) => carrier.tier !== targetTier)
  const list = kept.map((carrier) => `seq ${carrier.seq} (${carrier.kernelBlockId}, tier ${carrier.tier})`).join(', ')
  const first = carriers[0]!.kernelBlockId
  const last = carriers[carriers.length - 1]!.kernelBlockId
  return `  seqs ${start}..${end} rejected — a block-boundary distill consumes only tier-${targetTier} checkpoint blocks, but this span also covers ${list}; that block would stay active while its summary left the surface. Distill same-tier blocks only (e.g. bN..bM from the tier line) or split the span.`
}

export function protectedRowRejectionNote(
  start: number,
  end: number,
  hits: readonly number[],
  shadowed: readonly number[],
  session?: Session,
): string {
  const preview = hits.slice(0, 4).join(', ')
  const more = hits.length > 4 ? ` +${hits.length - 4} more` : ''
  const first = shadowed.indexOf(hits[0]!)
  const last = shadowed.indexOf(hits[hits.length - 1]!)
  const before = first > 0 ? shadowed.slice(0, first) : []
  const after = last >= 0 && last < shadowed.length - 1 ? shadowed.slice(last + 1) : []
  const slices = [before, after]
    .filter((slice) => slice.length > 0)
    .map((slice) => `${slice[0]}..${slice[slice.length - 1]}`)
  const recovery = slices.length === 0
    ? 'no part of this span is compressible while those rows are current — pick an OLDER span instead (the current nudge range table lists the live ranges)'
    : `the compressible part of this span is seq ${slices.join(' and ')} — submit them as separate content entries (or two compress calls), each with its own summary`
  // Why the guarded rows may not be folded, per channel. Without a session the
  // hits cannot be classified, so the wording stays the instruction-only text
  // this note has always carried (pinned by tests).
  let hasInstructions = false
  let hasCatalog = false
  let hasUserTurn = false
  if (session !== undefined) {
    for (const seq of hits) {
      const event = eventAtOf(session, seq)
      if (event === undefined) continue
      if (!hasInstructions && isAgentInstructionsRow(event)) hasInstructions = true
      if (!hasCatalog && isSkillCatalogRow(event)) hasCatalog = true
      if (!hasUserTurn && isRealUserTurn(event)) hasUserTurn = true
      if (hasInstructions && hasCatalog && hasUserTurn) break
    }
  }
  const reasons: string[] = []
  if (session === undefined) {
    reasons.push('the host re-injects the newest AGENTS.md copy the moment it leaves the surface, so compressing it reclaims nothing')
  } else if (!hasInstructions && !hasCatalog && !hasUserTurn) {
    // A session that identifies none of the hits must NOT claim an AGENTS.md
    // re-injection it cannot confirm: the rows stay guarded, the mechanism
    // stays unnamed.
    reasons.push('these rows must stay visible on the surface')
  } else {
    // Per-channel WHY (issue #185): the guarded channels fail differently when
    // folded — AGENTS.md comes straight back (host presence gate); a skill
    // catalog never does (resend keyed on the catalog digest, not visibility);
    // and the active user turn would vanish from the surface entirely.
    if (hasInstructions) {
      reasons.push('the host re-injects the newest AGENTS.md copy the moment it leaves the surface, so compressing it reclaims nothing')
    }
    if (hasCatalog) {
      reasons.push('a folded skill catalog is never re-sent — its resend gate is the catalog digest, which folding cannot change')
    }
    if (hasUserTurn) {
      reasons.push('the active user message must stay live to preserve conversation intent')
    }
  }
  // A hit set that is ONLY the active user turn must not be explained with the
  // AGENTS.md re-injection story (or its stale-copy escape): neither applies to
  // a user message. `guardedSurfaceSeqsOf` may also protect the newest real user
  // turn alongside the policy rows, hence the two labels.
  const userOnly = hasUserTurn && !hasInstructions && !hasCatalog
  const rowLabel = hasUserTurn ? 'CURRENT guarded row(s)' : 'CURRENT injected instruction row(s)'
  const staleCopyTail = userOnly ? '' : ' (older/stale copies of the same channel are fine to compress)'
  return `  seqs ${start}..${end} rejected — the span covers ${hits.length} ${rowLabel} (seq ${preview}${more}); ${reasons.join('; ')} — ${recovery}${staleCopyTail}`
}

/**
 * Kernel ref for one RESOLVED range edge's surface node (issue #155).
 * Resolved edges are tool-pairing-balanced and anchorable, but NO LONGER
 * guaranteed to carry a bare-`${seq}` ref: a multi-tool-call assistant
 * projects to `${seq}#${callId}` sub-ids, and an empty tool result projects
 * to nothing. Three tiers, in order:
 *
 *  1. the bare-seq id (user turns, single-call assistants, text-bearing results);
 *  2. the node's sub-ids in projection (= content) order — FIRST for a start
 *     edge (the kernel must consume the whole node from its first sub-message),
 *     LAST for an end edge (unreachable in practice: a node with open calls
 *     makes every cut after it unbalanced, so it can never be a resolved end
 *     edge);
 *  3. the nearest message-bearing LIVE node between this edge and the opposite
 *     edge (inclusive), walked along the SURFACE — never raw-id space, where
 *     shadowed nodes keep their refs and would anchor onto already-compressed
 *     messages. Walking inward only also guarantees the returned ref names a
 *     message the transaction actually shadows; a span whose interior carries
 *     no message at all (two adjacent empty results) yields undefined and the
 *     caller raises the existing "no assigned ref" error.
 */
export function edgeRefForSeq(
  session: Session,
  byRaw: Readonly<Record<string, string>>,
  seq: number,
  role: 'start' | 'end',
  oppositeSeq: number,
): string | undefined {
  const nodes = session.surface.nodes
  let index = -1
  let oppositeIndex = -1
  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i] === seq) index = i
    if (nodes[i] === oppositeSeq) oppositeIndex = i
  }
  if (index < 0 || oppositeIndex < 0) return undefined
  const direct = anchorRefForNode(session, byRaw, seq, role)
  if (direct !== undefined) return direct
  const step = role === 'start' ? 1 : -1
  // Walk from just past this edge toward the opposite edge, INCLUSIVE of it:
  // the opposite edge's own ref is a legitimate answer when nothing in between
  // carries one (e.g. [empty result, text result]).
  for (let i = index + step; i !== oppositeIndex + step; i += step) {
    const ref = anchorRefForNode(session, byRaw, nodes[i]!, role)
    if (ref !== undefined) return ref
  }
  return undefined
}

/** Bare-seq ref for one node, else its multi-call sub-id ref (see edgeRefForSeq). */
function anchorRefForNode(
  session: Session,
  byRaw: Readonly<Record<string, string>>,
  seq: number,
  role: 'start' | 'end',
): string | undefined {
  const direct = byRaw[String(seq)]
  if (direct !== undefined) return direct
  const event = eventAtOf(session, seq)
  if (event?.type !== 'assistant/message') return undefined
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  // The projection emits one sub-message PER CALL, including calls whose id is
  // absent (keyed `${seq}#`), so the gate must mirror that trigger exactly:
  // fewer than 2 calls means this node projected to a bare seq (tier 1 above).
  const ids = toolCallsOf(content).map((call) => call.id ?? '')
  if (ids.length < 2) return undefined
  // Projection order IS content order (projectEvent maps the calls in sequence).
  const ordered = role === 'start' ? ids : [...ids].reverse()
  for (const id of ordered) {
    const ref = byRaw[`${seq}#${id}`]
    if (ref !== undefined) return ref
  }
  return undefined
}


/** Active block ids whose covered originals overlap an already-folded seq span. */
function activeBlockFallbackHint(
  session: Session,
  start: number,
  end: number,
): string {
  const candidates: Array<{ kernelBlockId: string; tier: 1 | 2 | 3; range: string }> = []
  const nodes = session.surface.nodes
  for (const reg of blockRegistry(session)) {
    if (!reg.active) continue
    // A stale active block (carrier no longer on the surface) is not a
    // distillable target; suggesting it would send the model into a dead end.
    if (reg.summarySeq === null || !nodes.includes(reg.summarySeq as never)) continue
    const covered = expandShadowedSeqs(session, reg.blockId)
    if (covered.length === 0) continue
    const first = covered.reduce((min, seq) => Math.min(min, seq), covered[0]!)
    const last = covered.reduce((max, seq) => Math.max(max, seq), covered[0]!)
    if (last < start || first > end) continue
    candidates.push({
      kernelBlockId: reg.kernelBlockId,
      tier: reg.tier,
      range: `${first}..${last}`,
    })
  }
  if (candidates.length === 0) return ''
  candidates.sort((a, b) => b.tier - a.tier || a.range.localeCompare(b.range))
  const shown = candidates.slice(0, 3)
  const more = candidates.length > shown.length ? ` +${candidates.length - shown.length} more` : ''
  const list = shown.map((c) => `${c.kernelBlockId} (tier ${c.tier}, covers seq ${c.range})`).join(', ')
  const target = shown[0]!.kernelBlockId
  return ` — active block(s) ${list}${more} cover this span; to distill instead, call compress on the active block id (startSeq/endSeq: "${target}") — old raw seqs cannot be re-compressed`
}

/** Compose the sticky anchor inherited from distilled parent blocks (bounded). */
function inheritedAnchorForParents(session: Session, parentBlockIds: readonly string[]): string | undefined {
  if (parentBlockIds.length === 0) return undefined
  const byId = new Map(blockRegistry(session).map((entry) => [entry.blockId, entry]))
  const parts = parentBlockIds.flatMap((id) => {
    const entry = byId.get(id)
    return entry?.anchor === undefined ? [] : [{ label: entry.kernelBlockId, anchor: entry.anchor }]
  })
  return joinBlockAnchors(parts)
}

/** Sibling tool calls sharing the assistant message that issued `callId` (0 when alone). */
function siblingToolCallCount(session: Session, callId: string): number {
  for (const event of sessionEventsOf(session)) {
    if (event.type !== 'assistant/message') continue
    const content = (event.data as { message?: { content?: unknown } }).message?.content
    const calls = toolCallsOf(content)
    if (!calls.some((call) => call.id === callId)) continue
    return Math.max(0, calls.length - 1)
  }
  return 0
}

type CompressContentItem = NonNullable<CompressArgs['content']>[number]
type CompressPreparedRange = ResolvedSurfaceRange & {
  startSeq: number
  endSeq: number
  startRef: string
  endRef: string
  summary: string
  topic?: string
  /** Sticky semantic anchor for rollups (persisted in the block ledger). */
  anchor?: string
  /** 本段压缩时已绿的验收读数（结构化落盘）。 */
  verifiedReadings?: string[]
}

interface PreparedCompressRanges {
  ranges: CompressPreparedRange[]
  alreadyCompressedNotes: string[]
  rejectedNotes: string[]
  duplicateRangeNotes: string[]
}

/**
 * Resolve and validate compress content ranges without writing anything.
 * Shared by handleCompress (after orphan cleanup) and the preview dry run, so
 * a preview exercises the exact same boundary, pairing, guarded-row,
 * carrier/tier, duplicate and summary/facts checks as the real call.
 */
function prepareCompressRanges(
  session: Session,
  content: readonly CompressContentItem[],
  byRef: Readonly<Record<string, string>>,
  byRaw: Readonly<Record<string, string>>,
  fallbackTopic: string | undefined,
): PreparedCompressRanges {
  const ranges: CompressPreparedRange[] = []
  // Ranges whose whole span was already shadowed by earlier compressions.
  // They land as advisory warnings, never as errors or phantom blocks.
  const alreadyCompressedNotes: string[] = []
  // Ranges rejected because they cover a CURRENT injected instruction row —
  // hard reject before the kernel apply (supersedes the F7 warn-only draft,
  // see protectedRowRejectionNote): the kernel never sees these ranges, so no
  // phantom block can exist.
  const rejectedNotes: string[] = []
  // Range keys (`startRef::endRef`) already claimed by an accepted range in
  // THIS call: several requested ranges can resolve to ONE balanced span
  // (single tool results expand outward to the enclosing pair), and feeding
  // the same span twice makes the kernel stamp a block per request while only
  // one durable transaction can ever land for it (issue #201).
  const seenRangeKeys = new Set<string>()
  const duplicateRangeNotes: string[] = []
  const guardedSeqs = guardedSurfaceSeqsOf(session)
  for (const range of content) {
    const startSeq = parseBoundary(range.startSeq, byRef, session)
    const endSeq = parseBoundary(range.endSeq, byRef, session)
    let resolved: ResolvedSurfaceRange
    try {
      // Balance edges FIRST: the requested edges may sit mid-pair or on nodes
      // that project no bare-`${seq}` id (multi-tool-call assistants project to
      // `${seq}#${callId}` sub-ids; empty tool results project to nothing —
      // issue #155). resolveSurfaceRange shifts them to clean
      // tool-pairing-balanced cuts that ANCHOR (bare ref, sub-id, or the
      // empty-result fallback — see edgeRefForSeq), so the resolved refs exist
      // and the shadowed span matches the returned range. Edges shadowed by an
      // earlier compression (stale nudge table / old compress result) are
      // remapped to the still-live content of the span.
      resolved = resolveSurfaceRange(session, startSeq, endSeq)
    } catch (error) {
      if (error instanceof AlreadyCompressedRangeError) {
        const covering = error.coveringBlockIds
        const blockNote = covering.length === 0
          ? ''
          : ` (block ${covering[0]!.slice(0, 8)}${covering.length > 1 ? ` +${covering.length - 1} more` : ''})`
        const fallback = activeBlockFallbackHint(session, error.start, error.end)
        alreadyCompressedNotes.push(
          `  seqs ${error.start}..${error.end} already compressed${blockNote}${fallback === '' ? ' — nothing to reclaim; decompress to recover the originals' : fallback}`,
        )
        continue
      }
      throw error
    }
    // Hard reject BEFORE the kernel: a span covering a CURRENT injected policy
    // row has no legitimate outcome — the host re-injects the newest AGENTS.md
    // copy the moment it leaves the surface (compress → re-inject loop fuel,
    // issue #71), and a folded skill catalog never comes back at all (resend
    // keyed on the digest, issue #185). Stale copies pass: removing them while
    // the newest stays visible is the real cleanup and triggers no re-injection.
    // Probe the set that will ACTUALLY be shadowed (`shadowedSeqsOf`, the
    // positional slice the transaction prices) rather than a numeric interval —
    // see guardedRowsInSpan for why the interval false-positives on a locally
    // non-monotonic surface.
    const shadowedSpan = shadowedSeqsOf(session, resolved.start, resolved.end)
    const instructionHits = guardedRowsInSpan(guardedSeqs, shadowedSpan)
    if (instructionHits.length > 0) {
      rejectedNotes.push(protectedRowRejectionNote(resolved.start, resolved.end, instructionHits, shadowedSpan, session))
      continue
    }
    // An edge on an ACTIVE block's checkpoint summary node resolves to the
    // kernel block ref (bN) — the boundary that makes applyCompression distill
    // (tier 2/3) instead of folding the summary as a plain message.
    const startBlockRef = blockRefForSummarySeq(session, resolved.start)
    const endBlockRef = blockRefForSummarySeq(session, resolved.end)
    const startRef = startBlockRef ?? edgeRefForSeq(session, byRaw, resolved.start, 'start', resolved.end)
    const endRef = endBlockRef ?? edgeRefForSeq(session, byRaw, resolved.end, 'end', resolved.start)
    if (startRef === undefined || endRef === undefined) {
      throw new Error(
        `dsh-native-billion-context: seq ${resolved.start}..${resolved.end} has no assigned ref — `
        + 'the range must be on the current surface (use seqs from the latest nudge range table)',
      )
    }
    // A plain (message-ref) range must not fold a LIVE block's checkpoint
    // carrier. The kernel keeps that carrier visible — our projection marks it
    // via `summaryOfBlockId`, upstream #335 — but this host transaction replaces
    // the WHOLE span in one `surfaceOp`, so the carrier would leave the surface
    // anyway: the block's summary would vanish while the kernel still counts the
    // block as active. Block-ref boundaries (bN..bM) are the call that SHOULD
    // fold carriers (tier 2/3). Even then, the kernel consumes only blocks at
    // the lowest nested tier, so a mixed-tier span would strand the higher-tier
    // carriers the same way; reject any carrier that this transaction will not
    // consume.
    const carriers = liveCheckpointCarriersInSpan(session, shadowedSpan)
    if (carriers.length > 0) {
      if (startBlockRef == null && endBlockRef == null) {
        rejectedNotes.push(liveCarrierRejectionNote(resolved.start, resolved.end, carriers))
        continue
      }
      const registry = blockRegistry(session)
      const tierById = new Map(registry.map((entry) => [entry.kernelBlockId, entry.tier]))
      const tiers = carriers.map((carrier) => tierById.get(carrier.kernelBlockId) ?? 1)
      const targetTier = Math.min(...tiers) as 1 | 2 | 3
      if (tiers.some((tier) => tier !== targetTier)) {
        const annotated = carriers.map((carrier) => ({
          ...carrier,
          tier: tierById.get(carrier.kernelBlockId) ?? 1,
        }))
        rejectedNotes.push(mixedTierCarrierRejectionNote(resolved.start, resolved.end, annotated, targetTier))
        continue
      }
    }
    const rangeKey = `${startRef}::${endRef}`
    if (seenRangeKeys.has(rangeKey)) {
      // An earlier range in this call already owns this exact span: its summary
      // lands for the whole span, and a second block here could never get its
      // own durable transaction (the span leaves the surface after the first).
      duplicateRangeNotes.push(
        `  seqs ${range.startSeq}..${range.endSeq} resolve to the same span as an earlier range in this call (${resolved.start}..${resolved.end}) — skipped`,
      )
      continue
    }
    seenRangeKeys.add(rangeKey)
    const summary = composeSummaryWithFacts(range.summary, range.facts)
    ranges.push({
      ...resolved,
      startSeq,
      endSeq,
      startRef,
      endRef,
      // 把该段声明的已绿验收读数带上（缺位=不写键）
      ...(Array.isArray(range.verifiedReadings) && range.verifiedReadings.length > 0
        ? { verifiedReadings: range.verifiedReadings.map(String) }
        : {}),
      summary,
      ...(range.topic ?? fallbackTopic) === undefined ? {} : { topic: range.topic ?? fallbackTopic },
      ...(normalizeBlockAnchor(range.anchor) === undefined ? {} : { anchor: normalizeBlockAnchor(range.anchor)! }),
    })
  }
  return { ranges, alreadyCompressedNotes, rejectedNotes, duplicateRangeNotes }
}

/** Live active blocks with their current checkpoint seqs, `bN → seq N`. */
function checkpointSeqRows(session: Session): string[] {
  const rows: string[] = []
  for (const entry of blockRegistry(session)) {
    if (!entry.active) continue
    const seq = summarySeqOfKernelBlock(session, entry.kernelBlockId)
    if (seq !== null) rows.push(`${entry.kernelBlockId} → seq ${seq}`)
  }
  return rows
}

/** Compact read-only state tail: Surface, live active blocks, top ranges. */
function compactStatusTail(
  session: Session,
  kernelView: KernelRangeView,
  agent: Agent,
  limit = 6,
): string[] {
  const lines: string[] = [`Surface: ${surfaceSummary(session)}`]
  const checkpoints = checkpointSeqRows(session)
  lines.push(
    checkpoints.length === 0
      ? 'Checkpoint seqs: none (no live active blocks).'
      : `Checkpoint seqs (active blocks — compress a checkpoint seq to distill it): ${checkpoints.join(', ')}`,
  )
  const allRanges = buildCompressibleSeqRanges(session, kernelView, {
    preserveRecent: 5,
    stripOrphans: false,
    mediaPriceOf: meterMediaPriceResolver(agent, session),
  })
  if (allRanges.length === 0) {
    lines.push('Compressible ranges: none right now (all live ranges are folded or protected).')
  } else {
    const shown = selectRangeRows(allRanges, limit)
    lines.push(rangeTableTitle(allRanges.length, shown.length))
    lines.push(...renderRangeLines(shown))
  }
  return lines
}

/**
 * Read-only turn projection shared by preview and the fresh status tail.
 * Never calls store.set, strips orphans, hides nodes, or writes session events;
 * the returned turn.state carries freshly assigned refs for read-only lookup.
 */
async function readOnlyCompressView(env: ToolEnvironment, agent: Agent) {
  const session = agent.session
  const state = env.store.stateFor(session)
  const surface = surfaceEventsOf(session)
  const toolNames = buildToolCallIndex(surface)
  const coreMessages = allLogMessages(session)
  const surfaceMessages = eventsToCoreMessages(surface, toolNames)
  const tokenCount = resolveTokenCount(agent, surfaceMessages)
  const window = await resolveEffectiveWindow(env, agent)
  const config = kernelConfigFor({ ...env, modelContextLimit: window.limit })
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount })
  const kernelView: KernelRangeView = { ranges: turn.nudge?.compressibleRanges ?? [], refs: turn.state.messageRefs }
  return { session, state, surface, toolNames, coreMessages, surfaceMessages, tokenCount, window, config, turn, kernelView }
}

/** Current state after the caller's writes, computed without persisting. */
async function currentStatusTail(env: ToolEnvironment, agent: Agent): Promise<string[]> {
  const view = await readOnlyCompressView(env, agent)
  return compactStatusTail(view.session, view.kernelView, agent)
}

/** Diagnostics must never turn a completed compression into a failure. */
async function safeStatusTail(env: ToolEnvironment, agent: Agent): Promise<string[]> {
  try {
    return await currentStatusTail(env, agent)
  } catch (error) {
    return [`Status tail unavailable: ${errorMessage(error)}`]
  }
}

function orphanCleanupNote(session: Session): string | undefined {
  const orphans = orphanedSurfaceToolSeqs(session, openToolCallIds(session))
  if (orphans.length === 0) return undefined
  const shown = orphans.slice(0, 8).join(', ')
  const more = orphans.length > 8 ? ` +${orphans.length - 8} more` : ''
  return `Note: a real compress would prune ${orphans.length} orphaned/broken tool message(s) first (seq ${shown}${more}); this preview is read-only and ran on the current surface.`
}

function contextPressureLine(view: { tokenCount: number; window: AcpWindow }): string {
  const pct = view.window.limit > 0 ? Math.round((view.tokenCount / view.window.limit) * 100) : 0
  return `Context pressure: ~${view.tokenCount} tokens of ${view.window.limit} window (${pct}%, ${view.window.source}).`
}

/**
 * Read-only compress preview:
 * - no content: current context breakdown + nudge status + active blocks +
 *   compressible ranges;
 * - with content: full validation and host-meter savings estimate from the
 *   kernel's own applyCompression, without persisting anything.
 */
async function handleCompressPreview(
  env: ToolEnvironment,
  args: CompressArgs,
  exec: ToolRunContext,
): Promise<TextOutput> {
  const agent = requireAgent(exec)
  const session = agent.session
  const view = await readOnlyCompressView(env, agent)
  const lines: string[] = []
  const orphanNote = orphanCleanupNote(session)

  if (args.content === undefined) {
    lines.push('[preview] compress status — read-only; no block was written and nudge state was not advanced.')
    const report = buildStatusReport(
      view.turn.state,
      eventsToCoreMessages(view.surface.filter((event) => isCheckpointNode(event) === false), view.toolNames),
      defaultCountTokens,
      {},
    )
    const reportLines = report.split('\n').filter((line) => !line.startsWith('Tip: buildStatusReport'))
    while (reportLines.length > 0 && reportLines[reportLines.length - 1]!.trim() === '') reportLines.pop()
    lines.push('', ...reportLines, '', contextPressureLine(view))
    const nudge = view.turn.nudge
    lines.push(nudge === undefined
      ? 'Nudge: unavailable'
      : `Nudge: ${nudge.shouldInject ? 'ACTIVE' : 'idle'} — ${nudge.reason}`)
    if (orphanNote !== undefined) lines.push(orphanNote)
    lines.push('', ...compactStatusTail(session, view.kernelView, agent))
    lines.push('', 'Preview only — no block was written, no events appended, no nudge state advanced. Add content with preview:true to dry-run a planned fold, or omit preview to compress.')
    return { text: lines.join('\n') }
  }

  lines.push('[preview] compress dry run — read-only; nothing was written.')
  validateContentItems(args.content)
  const prepared = prepareCompressRanges(
    session,
    args.content,
    view.turn.state.messageRefs.byRef,
    view.turn.state.messageRefs.byRaw,
    args.topic,
  )
  const notes = [...prepared.alreadyCompressedNotes, ...prepared.duplicateRangeNotes, ...prepared.rejectedNotes]
  const dryLines: string[] = []
  const issueLines: string[] = []
  let landed = 0
  let shadowedTokensTotal = 0
  let summaryTokensTotal = 0
  let blocksCreated = 0
  let dryRunFailed = false

  if (prepared.ranges.length > 0) {
    const applied = env.kernel.applyCompression({
      ranges: prepared.ranges.map(({ startRef, endRef, summary, topic }) => ({ startRef, endRef, summary, topic })),
      messages: view.coreMessages,
      state: view.turn.state,
      config: view.config,
    })
    blocksCreated = applied.result.blocksCreated
    dryRunFailed = applied.result.errors.length > 0 && blocksCreated === 0
    const previousIds = new Set(view.turn.state.blocks.map((block) => block.blockId))
    const newBlocks = applied.state.blocks.filter((block) => !previousIds.has(block.blockId))
    const blockByRangeKey = new Map(newBlocks.map((block) => [`${block.startRef}::${block.endRef}`, block]))
    for (const range of prepared.ranges) {
      const key = `${range.startRef}::${range.endRef}`
      const block = blockByRangeKey.get(key)
      if (block === undefined) continue
      const { start, end } = range
      const shadowed = shadowedSeqsOf(session, start, end)
      const media = mediaBlocksOfSeqs(session, shadowed)
      const shadowedTokens = shadowedTokensViaMeter(session, shadowed, agent.ctx)
      const summaryTokens = hostPriceSummary([{ type: 'text', text: range.summary }, ...media])
      shadowedTokensTotal += shadowedTokens
      summaryTokensTotal += summaryTokens
      landed += 1
      const tier = block.tier === 2 || block.tier === 3 ? block.tier : 1
      const adjusted = start !== range.startSeq || end !== range.endSeq
      const note = range.recovered === true
        ? ` (seqs ${range.startSeq}..${range.endSeq} were already shadowed — would compress the live remainder ${start}..${end})`
        : adjusted
          ? ` (adjusted from ${range.startSeq}..${range.endSeq} to balanced edges)`
          : ''
      const mediaLabel = media.length > 0 ? `, ${media.length} media attachment(s) preserved` : ''
      dryLines.push(
        `  would create block: seqs ${start}..${end}, ${shadowed.length} messages shadowed, tier ${tier}${mediaLabel}${note}; host-meter estimate: ${shadowedTokens} shadowed − ${summaryTokens} summary`,
      )
    }
    for (const warning of applied.result.warnings) issueLines.push(`  ${modelFacingText(warning)}`)
    for (const error of applied.result.errors) issueLines.push(`  ${modelFacingText(error)}`)
  }

  const net = shadowedTokensTotal - summaryTokensTotal
  const basis = `host-meter estimate: ${shadowedTokensTotal} shadowed − ${summaryTokensTotal} summary`
  let summaryLine: string
  if (prepared.ranges.length === 0) {
    summaryLine = 'Would compress 0 block(s) — no ranges accepted.'
  } else if (dryRunFailed) {
    summaryLine = 'Would compress 0 block(s) — dry-run validation failed.'
  } else if (landed === 0 && blocksCreated === 0) {
    summaryLine = 'Would compress 0 block(s) — every range was skipped.'
  } else {
    summaryLine = net >= 0
      ? `Would compress ${landed} block(s), ~${net} tokens reclaimed (${basis}); nothing was written.`
      : `Would compress ${landed} block(s), net increase ${-net} tokens (${basis}); nothing was written.`
  }
  lines.push('', summaryLine)
  const details = [...dryLines, ...issueLines, ...notes]
  if (details.length > 0) lines.push(...details)
  if (orphanNote !== undefined) lines.push('', orphanNote)
  lines.push('', ...compactStatusTail(session, view.kernelView, agent))
  lines.push('', 'Preview only — nothing was written; rerun with preview omitted to apply.')
  return { text: lines.join('\n') }
}

async function handleCompress(env: ToolEnvironment, args: CompressArgs, exec: ToolRunContext): Promise<TextOutput> {
  const agent = requireAgent(exec)
  const session = agent.session
  const previewArgs = unwrapCompressArgs(args)
  if (previewArgs?.preview === true) {
    return handleCompressPreview(env, previewArgs, exec)
  }
  // Clean orphan tool messages before any range solve: a single orphan result
  // corrupts the pairing balance cache and rejects every large range (issue
  // #18). Every call still in flight — the compress call itself AND any
  // sibling tool called in the same assistant message — must be excluded from
  // orphan pruning: its tool/result lands at the end of the step, and pruning
  // the call now would orphan that result.
  stripOrphanedSurfaceToolMessages(session, openToolCallIds(session))
  const state = env.store.stateFor(session)
  // The kernel gets the FULL log (visible + shadowed): syncBlocks deactivates
  // a block whose consumed messages are absent, and resolveBoundaries refuses
  // to anchor a block ref it cannot find, so tier-2/3 distillation needs the
  // originals present. The token count uses the same priority chain as the
  // nudge (projectedTokens → surfaceTokens → character heuristic).
  const coreMessages = allLogMessages(session)
  const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session))
  const tokenCount = resolveTokenCount(agent, surfaceMessages)
  const window = await resolveEffectiveWindow(env, agent)
  const config = kernelConfigFor({ ...env, modelContextLimit: window.limit })

  // Assign refs / advance state exactly like a turn would.
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount })
  env.store.set(session, turn.state)
  const byRaw = turn.state.messageRefs.byRaw
  // mN drilldown refs resolve against the CURRENT turn's ref map (not the
  // stored state) — acp_status's turn is never persisted, so its mN rows only
  // exist here; the deterministic re-assignment yields the same mN for the
  // same messages (see parseBoundary).
  const byRef = turn.state.messageRefs.byRef

  // Tolerate the wrapped-arguments forms some models emit (double-nested
  // `{ arguments: "..." }`), which the old DSH validator surfaced as
  // `"arguments" must be an object` and sent the model into a retry loop.
  const unwrapped = unwrapCompressArgs(args)
  if (unwrapped === null || unwrapped.content === undefined) {
    const tail = await safeStatusTail(env, agent)
    return {
      text: `compress: missing content — pass the content array directly: compress({ content: [{ startSeq, endSeq, summary, facts }] }), or call compress({ preview: true }) for a read-only status report.\n\n${tail.join('\n')}`,
    }
  }
  args = unwrapped
  // Items-level required check AFTER the envelope peel (see
  // validateContentItems for why the schema gate alone cannot do this).
  validateContentItems(args.content!)

  const { ranges, alreadyCompressedNotes, duplicateRangeNotes, rejectedNotes } = prepareCompressRanges(
    session,
    args.content!,
    byRef,
    byRaw,
    args.topic,
  )

  // Nothing to do: every requested range was already compressed, rejected, or
  // a duplicate of an earlier range in the same call.
  if (ranges.length === 0) {
    const text = ['Compressed 0 block(s), ~0 tokens reclaimed.', ...alreadyCompressedNotes, ...duplicateRangeNotes, ...rejectedNotes]
    if (alreadyCompressedNotes.length > 0) {
      text.push('  (all requested ranges were already compressed — decompress a block to recover its originals)')
    } else if (duplicateRangeNotes.length > 0 && rejectedNotes.length === 0) {
      text.push('  (nothing compressed — every range resolved to a span an earlier range in this call already covers)')
    } else if (rejectedNotes.length > 0) {
      text.push('  (nothing compressed — every range covered a current guarded row, an injected policy row or the active user turn; see the rejections above)')
    }
    const tail = await safeStatusTail(env, agent)
    return { text: `${text.join('\n')}\n\n${tail.join('\n')}` }
  }

  const applied = env.kernel.applyCompression({
    ranges: ranges.map(({ startRef, endRef, summary, topic }) => ({ startRef, endRef, summary, topic })),
    messages: coreMessages,
    state: turn.state,
    config,
    // Deliberately NOT overriding protectedMessageIds: with the full log the
    // kernel's recent/last-user protection is computed over the same
    // non-block-covered messages as the visible feed, so default behavior is
    // preserved. Any 'Excluded N protected message(s)' warning is surfaced.
  })
  // A kernel error for ONE range must not poison the whole call: the other
  // ranges still created blocks. This matters for issue #18's "phantom range"
  // — messages absorbed into an earlier block's effectiveMessageIds (kernel
  // boundary adjustment) but still live on the surface resolve fine but make
  // the kernel throw "Range contains no compressible messages". Fail only
  // when NOTHING landed; otherwise land the successes and surface the
  // failures as advisory lines below.
  if (applied.result.errors.length > 0 && applied.result.blocksCreated === 0) {
    const tail = await safeStatusTail(env, agent)
    return { text: `compress failed: ${modelFacingText(applied.result.errors.join('; '))}\n\n${tail.join('\n')}` }
  }
  env.store.set(session, applied.state)
  if (applied.result.blocksCreated > 0) {
    // Hide this compress call/result after the tool result lands, so the
    // compaction summary never sits between an assistant tool_calls block and
    // its tool response (strict providers reject that sequence).
    env.compressCallIdsToHide?.add(exec.callId)
  }

  // Match freshly created kernel blocks to the requested ranges by their
  // range key (the kernel stamps startRef/endRef onto each new block).
  const previousIds = new Set(turn.state.blocks.map((block) => block.blockId))
  const newBlocks = applied.state.blocks.filter((block) => !previousIds.has(block.blockId))
  const blockByRangeKey = new Map(newBlocks.map((block) => [`${block.startRef}::${block.endRef}`, block]))
  // Warnings carry two shapes: range-prefixed ("Skipped range (a..b) — …")
  // attributable to a specific range, and free-form ("Excluded N protected
  // message(s) …") attributable to the call as a whole.
  const warningByRangeKey = new Map<string, string[]>()
  const freeWarnings: string[] = []
  for (const warning of applied.result.warnings) {
    const match = /^Skipped range \((.+?)\.\.(.+?)\)/.exec(warning)
    if (match !== null) {
      const key = `${match[1]}::${match[2]}`
      const list = warningByRangeKey.get(key) ?? []
      list.push(warning)
      warningByRangeKey.set(key, list)
    } else {
      freeWarnings.push(warning)
    }
  }

  const lines: string[] = []
  let skippedRanges = 0
  let shadowedTokensTotal = 0
  let summaryTokensTotal = 0
  let landedBlocks = 0
  for (const range of ranges) {
    const key = `${range.startRef}::${range.endRef}`
    const block = blockByRangeKey.get(key)
    if (block === undefined) {
      // The kernel skipped this range (already compressed / overlapped): no
      // kernel block was created, so no durable transaction is landed — the
      // ledger must never record a block the kernel does not know.
      skippedRanges += 1
      const warnings = warningByRangeKey.get(key) ?? []
      for (const warning of warnings) lines.push(`  ${modelFacingText(warning)}`)
      continue
    }
    // The edges were already balanced above; shadow exactly that span.
    const { start, end } = range
    const shadowed = shadowedSeqsOf(session, start, end)
    // Last line of defense before the durable write: if an earlier landed
    // transaction in this batch removed this span from the surface (the kernel
    // can stamp one block per requested range even when several share refs),
    // skip instead of transacting — a summary whose shadowedSeqs no longer
    // name an exact current surface span bricks the session log on next load
    // (issue #201). runCompactionTransaction re-validates and would throw;
    // skipping keeps the rest of the batch landing.
    if (!isExactSurfaceSpan(session, start, end, shadowed)) {
      skippedRanges += 1
      lines.push(`  skipped seqs ${start}..${end}: already shadowed by an earlier range in this call`)
      continue
    }
    // Price the reclaimed tokens in the HOST's token vocabulary (rule 12):
    // prefer the live meter's per-node prices, fall back to the exact mirror.
    // NEVER defaultCountTokens — that overdraws the meter on CJK (issue #54).
    const shadowedTokens = shadowedTokensViaMeter(session, shadowed, agent.ctx)
    const tier = block.tier === 2 || block.tier === 3 ? block.tier : 1
    const parentBlockIds = compactionIdsOfKernelBlocks(session, block.directBlockIds)
    // Provenance follows the LIVE route, not `agent.options`: after a mid-session
    // model switch the latter is a stale snapshot (the PREVIOUS route), so the
    // summary node would be stamped with a route the summary did not come from.
    const { provider, model } = routeFor(agent)
    // Media preservation (general, not format-specific): the replacement
    // checkpoint carries the original image/file blocks alongside the summary.
    // The attachments are content-addressed, so this copies references, not
    // bytes; fork/resume replay the same blocks and a multimodal model still
    // sees the image after the span is folded.
    const media = mediaBlocksOfSeqs(session, shadowed)
    // Sticky anchor: prefer the model-written anchor; a tier-2/3 distillation
    // that omitted one inherits the parents' anchors so exact facts do not
    // vanish when a later rollup hides this block's summary.
    const stickyAnchor = normalizeBlockAnchor(range.anchor)
      ?? inheritedAnchorForParents(session, parentBlockIds)
      ?? deriveBlockAnchor(range.summary)
    const { compactionId, seqs: transactionSeqs } = runCompactionTransaction(session, {
      start,
      end,
      shadowedSeqs: shadowed,
      summary: [{ type: 'text', text: range.summary }, ...media],
      shadowedTokenCount: shadowedTokens,
      provider,
      model,
      tier,
      origin: 'model',
      trigger: 'explicit',
      ...(stickyAnchor === undefined ? {} : { anchor: stickyAnchor }),
      summaryScope: 'conversation',
      kernelBlockId: block.blockId,
      // Every block landed by this tool call shares its call id; the browser
      // half groups them into one disclosure row without losing per-block
      // durability or search/decompress.
      batchId: String(exec.callId),
      ...(range.topic === undefined ? {} : { topic: range.topic }),
      ...(parentBlockIds.length === 0 ? {} : { parentBlockIds }),
      // Record the kernel block's raw coverage so a restarted engine
      // rehydrates the SAME effective messages (a tier-2 block's coverage is
      // its parents' originals, not the checkpoint node).
      directMessageIds: block.directMessageIds,
      effectiveMessageIds: block.effectiveMessageIds,
      // 已绿验收读数随压缩块落盘（缺位=不写键）
      ...(range.verifiedReadings === undefined ? {} : { verifiedReadings: range.verifiedReadings }),
    })
    shadowedTokensTotal += shadowedTokens
    summaryTokensTotal += hostPriceSummary([{ type: 'text', text: range.summary }, ...media])
    landedBlocks += 1
    const adjusted = start !== range.startSeq || end !== range.endSeq
    // Always report the tier, even tier 1: a silently-downgraded distill
    // (boundary moved off the checkpoint seq → the kernel folds a plain
    // message) must be visible to the model immediately, or the model keeps
    // believing the distillation landed (issue #60, failure mode 2).
    const tierLabel = `, tier ${tier}`
    // Verified readings must be READABLE, not just durable: echo the recorded readings back in the
    // compress result, otherwise "later steps need not re-run them" is unreachable
    // (the field had no other production reader).
    const readingsLabel = range.verifiedReadings !== undefined && range.verifiedReadings.length > 0
      ? `, verified: ${range.verifiedReadings.join('; ')}`
      : ''
    const note = range.recovered === true
      ? ` (seqs ${range.startSeq}..${range.endSeq} were already shadowed — compressed the live remainder ${start}..${end})`
      : adjusted
        ? ` (adjusted from ${range.startSeq}..${range.endSeq} to balanced edges)`
        : ''
    const mediaLabel = media.length > 0 ? `, ${media.length} media attachment(s) preserved` : ''
    const anchorLabel = stickyAnchor === undefined ? '' : ', anchor saved'
    lines.push(
      `  block ${compactionId.slice(0, 8)}: seqs ${start}..${end}, ${shadowed.length} messages shadowed${tierLabel}${readingsLabel}${mediaLabel}${anchorLabel}${note}`,
    )
  }

  // One accounting basis for BOTH the durable shadowedTokenCount claims and
  // this result: the host token-meter's fixed heuristic. `reclaimed` is the
  // net of shadowed originals minus the host-price of the replacement
  // checkpoint (framed summary + media), so the number is auditable.
  const netReclaimed = shadowedTokensTotal - summaryTokensTotal
  const summaryLine = netReclaimed >= 0
    ? `Compressed ${landedBlocks} block(s), ~${netReclaimed} tokens reclaimed (host-meter basis: ${shadowedTokensTotal} shadowed − ${summaryTokensTotal} summary).`
    : `Compressed ${landedBlocks} block(s), net increase ${-netReclaimed} tokens (host-meter basis: ${shadowedTokensTotal} shadowed − ${summaryTokensTotal} summary).`
  const siblings = siblingToolCallCount(session, String(exec.callId))
  if (landedBlocks > 0 && siblings > 0) {
    freeWarnings.push(
      `  self-clean note: this compress shared its assistant step with ${siblings} sibling tool call(s), so that step (including its reasoning) cannot be pruned without losing the siblings. Call compress alone in its assistant step next time.`,
    )
  }
  const totalSkipped = skippedRanges + alreadyCompressedNotes.length + duplicateRangeNotes.length + rejectedNotes.length
  const failedLines = applied.result.errors.map((error) => `  ${modelFacingText(error)}`)
  const warningLines = [
    ...freeWarnings.map((warning) => `  ${modelFacingText(warning)}`),
    ...failedLines,
    ...alreadyCompressedNotes,
    ...duplicateRangeNotes,
    ...rejectedNotes,
    ...lines,
  ]
  const footer = totalSkipped > 0
    ? `  (${totalSkipped} range(s) skipped or failed — see above)`
    : ''
  const body = [summaryLine, ...warningLines, footer].filter((line) => line !== '').join('\n')
  const tail = await safeStatusTail(env, agent)
  return { text: `${body}\n\n${tail.join('\n')}` }
}

const decompressParameters = {
  blockId: { type: 'string' as const, description: 'Block id: the kernel block ref `bN` (e.g. b1) from a checkpoint pointer or search result, or a compaction id / prefix from search_context. Optional when `seq` is given — the owning block is resolved from the seq.' },
  offset: { type: 'integer' as const, description: 'Start position in the block\'s message list (default 0). Blocks are paged by size — each page stays under the host tool-result trim budget (up to 100 messages) — so follow the continue hint in the result to walk the rest.' },
  limit: { type: 'integer' as const, description: 'Messages per page (default 100; values above 100 are capped to 100). Pages are also bounded by a character budget, so long messages return fewer than this per call.' },
  seq: { type: 'integer' as const, description: 'Recover ONE message of the block by its `seq N` (search_context refs, checkpoint `(seq N)` pointers). A single long message is returned as a bounded excerpt — add `query` to jump straight to the matching region instead.' },
  query: { type: 'string' as const, description: 'Only return windows around this query inside the message(s): the matched region with `chars start-end` offsets, not the whole message.' },
  radius: { type: 'integer' as const, description: 'Characters of context kept on each side of a query match (default 260, capped at 1200).' },
  maxWindows: { type: 'integer' as const, description: 'Upper bound on query windows per call (default 20, capped at 100). Raise it when you need to enumerate EVERY occurrence.' },
  startId: { type: 'integer' as const, description: 'First seq of a message range inside the block (inclusive). Combine with endId.' },
  endId: { type: 'integer' as const, description: 'Last seq of a message range inside the block (inclusive).' },
  toFile: { type: 'string' as const, description: 'Write the rendered result to this path instead of returning it inline; the tool returns the path and size. Useful for exporting a block to a file for bash/grep.' },
  maxChars: { type: 'integer' as const, description: 'Cap on the inline result for targeted reads (default 24000, up to 60000). Use toFile for larger exports.' },
  includeSummary: { type: 'boolean' as const, description: 'Include the full block summary header in targeted reads (default false — targeted reads emit a compact one-line block header).' },
} as const

interface DecompressArgs {
  blockId?: string
  offset?: number
  limit?: number
  seq?: number
  query?: string
  radius?: number
  maxWindows?: number
  startId?: number
  endId?: number
  toFile?: string
  maxChars?: number
  includeSummary?: boolean
}

/** Windows around query-term hits in one text: `[{ start, end }]`, merged when
 *  they overlap. Generic passage scanning — the caller supplies the terms. */
export function queryWindows(text: string, query: string, radius: number, maxWindows: number): Array<{ start: number; end: number }> {
  const lower = text.toLowerCase()
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter((term) => term.length >= 2))]
  const spans: Array<{ start: number; end: number }> = []
  for (const term of terms) {
    let from = 0
    for (;;) {
      const index = lower.indexOf(term, from)
      if (index < 0) break
      spans.push({ start: Math.max(0, index - radius), end: Math.min(text.length, index + term.length + radius) })
      from = index + term.length
      if (spans.length > 200) break
    }
  }
  spans.sort((a, b) => a.start - b.start)
  const merged: Array<{ start: number; end: number }> = []
  for (const span of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end)
    else merged.push({ ...span })
  }
  return merged.slice(0, maxWindows)
}

/** Resolve a block arg to its durable compaction id: exact `bN` kernel ref
 *  first (acp_status shows `bN`), then the compaction-id prefix match that
 *  search_context has always used. The `bN` branch is exact
 *  (`/^b\d+$/` with `$`), so a UUID that happens to start with `b1` cannot be
 *  shadowed — full UUIDs and 8-char prefixes never match the anchored regex. */
function resolveBlockId(session: Session, arg: string): string | null {
  const byKernelRef = blockIdOfKernelRef(session, arg)
  if (byKernelRef !== null) return byKernelRef
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  const byPrefix = ledger.find((entry) => entry.blockId.startsWith(arg))
  return byPrefix?.blockId ?? null
}

function handleDecompress(_env: ToolEnvironment, rawArgs: DecompressArgs, exec: ToolRunContext): TextOutput {
  const args = unwrapEnvelope<DecompressArgs>(rawArgs)
  const session = requireAgent(exec).session
  const blockArg = args.blockId ?? ''
  let blockId = blockArg === '' ? null : resolveBlockId(session, blockArg)
  if (blockId === null && args.seq !== undefined) {
    // seq-only call: find the folded message's owning block, so the caller does
    // not have to carry a block id it never sees (the folded index lists seqs).
    const owner = blockRegistry(session)
      .filter((entry) => entry.active)
      .find((entry) => expandShadowedSeqs(session, entry.blockId).includes(args.seq as number))
    blockId = owner?.blockId ?? null
  }
  if (blockId === null) {
    return {
      text: blockArg === ''
        ? 'decompress: pass a blockId (from a checkpoint pointer or search result), or a seq to resolve its owning block'
        : `decompress: block "${blockArg}" not found (use a block id from a checkpoint pointer or search result)`,
    }
  }
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  const block = ledger.find((entry) => entry.blockId === blockId)
  if (block === undefined) {
    return { text: `decompress: block "${args.blockId}" not found (use a block id from a checkpoint pointer or search result)` }
  }
  // Tier-2/3 blocks shadow parent checkpoint nodes: expand to the originals.
  // Page by BOTH message count and rendered chars so a normal page stays under
  // the host's tool-result pruner threshold (DEFAULT_DECOMPRESS_PAGE_CHARS);
  // renderLen prices each message exactly as it will appear on this page.
  const expanded = expandShadowedSeqs(session, block.blockId)
  const extras = extrasOf(session)
  const summaryText = extras.rewritten.get(block.blockId) ?? block.summary
  const maybeOut = (payload: string): TextOutput => {
    if (args.toFile === undefined || args.toFile === '') return { text: payload }
    return writeToolOutputFile(args.toFile, payload, 'decompress', `decompress: wrote ${payload.length} chars to ${args.toFile}`)
  }
  const tierNote = block.tier > 1 ? ` (tier ${block.tier}, distills ${block.parentBlockIds.length} block(s))` : ''
  // Targeted recovery: `seq` pins one message, `query` returns only the windows
  // that matched. A single consumed turn can be hundreds of kilobytes, so the
  // pager below would hand back the whole message (the char budget always takes
  // at least one message) and blow the context. Windows keep the recovery
  // proportional to the question instead of to the document.
  const targeted = args.seq !== undefined || args.query !== undefined || args.startId !== undefined || args.endId !== undefined
  if (targeted) {
    const wanted = args.seq !== undefined
      ? expanded.filter((seq) => seq === args.seq)
      : (args.startId !== undefined || args.endId !== undefined)
        ? expanded.filter((seq) => (args.startId === undefined || seq >= args.startId) && (args.endId === undefined || seq <= args.endId))
        : expanded.slice(0, Math.max(1, Math.min(args.limit ?? 3, 10)))
    if (wanted.length === 0) {
      return {
        text: args.seq === undefined
          ? `decompress: block ${block.blockId} has no recoverable content in the requested range (seq ${expanded[0] ?? '—'}..${expanded[expanded.length - 1] ?? '—'})`
          : `decompress: seq ${args.seq} is not inside block ${block.blockId} (it has ${expanded.length} messages: seq ${expanded[0] ?? '—'}..${expanded[expanded.length - 1] ?? '—'})`,
      }
    }
    const radius = Math.max(40, Math.min(args.radius ?? 260, 1200))
    const regEntry = blockRegistry(session).find((entry) => entry.blockId === block.blockId)
    const kId = regEntry?.kernelBlockId ?? block.kernelBlockId
    const metaParts: string[] = []
    if (kId) metaParts.push(kId)
    metaParts.push(`tier ${block.tier}`)
    if (block.topic) metaParts.push(block.topic)
    const targetedHeader = args.includeSummary === true
      ? `Block ${block.blockId} — ${summaryText}${tierNote}`
      : `Block ${block.blockId.slice(0, 8)} (${metaParts.join(', ')}):`
    const out: string[] = [targetedHeader, '']
    for (const seq of wanted) {
      const event = eventAtOf(session, seq)
      const text = event === undefined ? '' : extractEventText(event)
      if (text.length === 0) continue
      if (args.query === undefined || args.query.trim() === '') {
        out.push(`[seq ${seq}] (${text.length} chars — pass query to jump to the relevant window)\n${text.slice(0, DEFAULT_DECOMPRESS_PAGE_CHARS)}${text.length > DEFAULT_DECOMPRESS_PAGE_CHARS ? '\n… (truncated)' : ''}`)
        continue
      }
      const windows = queryWindows(text, args.query, radius, Math.max(1, Math.min(args.maxWindows ?? 20, 100)))
      if (windows.length === 0) {
        out.push(`[seq ${seq}] no match for "${args.query}" in this message (${text.length} chars); head:\n${text.slice(0, 400)}…`)
        continue
      }
      out.push(`[seq ${seq}] ${windows.length} window(s) for "${args.query}" of ${text.length} chars:`)
      windows.forEach((window, i) => {
        out.push(`  window ${i + 1} (chars ${window.start}-${window.end}): ${text.slice(window.start, window.end).replace(/\s+/g, ' ').trim()}`)
      })
    }
    const joined = out.join('\n')
    const cap = Math.max(1000, Math.min(args.maxChars ?? 24000, 60000))
    const bounded = joined.length > cap
      ? `${joined.slice(0, cap)}\n… (truncated at ${cap} chars; raise maxChars, narrow the range, or use toFile + grep)` 
      : joined
    return maybeOut(bounded)
  }
  const page = sliceDecompressPage(
    expanded,
    args.offset ?? 0,
    args.limit ?? DEFAULT_DECOMPRESS_PAGE,
    DEFAULT_DECOMPRESS_PAGE_CHARS,
    (seq) => {
      const event = eventAtOf(session, seq)
      const text = event === undefined ? '' : extractEventText(event)
      return text.length === 0 ? 0 : `[seq ${seq}] ${text}`.length
    },
  )
  if (page.total === 0 || page.seqs.length === 0) {
    const where = page.total === 0 ? '' : ` has ${page.total} messages; offset ${page.offset} is past the end — use an offset below ${page.total}, or omit it`
    return { text: page.total === 0 ? `Block ${block.blockId} — ${block.summary}\n\n(no recoverable content)` : `decompress: block ${block.blockId}${where}` }
  }
  const parts: string[] = []
  for (const seq of page.seqs) {
    const event = eventAtOf(session, seq)
    const text = event === undefined ? '' : extractEventText(event)
    if (text.length > 0) parts.push(`[seq ${seq}] ${text}`)
  }
  // Marker + continue hint LEAD the payload, not trail it: if a page is ever
  // oversized and the host drops its middle, the "this page is partial" line
  // survives up top rather than being the exact line that gets trimmed away.
  const lines: string[] = []
  lines.push(`[messages ${page.offset + 1}..${page.offset + page.seqs.length} of ${page.total}]`)
  if (!page.exhausted) lines.push(`More available — continue with decompress({ blockId: "${block.blockId}", offset: ${page.offset + page.seqs.length} })`)
  return maybeOut(`Block ${block.blockId} — ${summaryText}${tierNote}\n\n${lines.join('\n')}\n\n${parts.join('\n\n') || '(no text content on this page)'}`)
}

const searchParameters = {
  query: { type: 'string' as const, required: true, description: 'Search terms to find inside compressed blocks.' },
  limit: { type: 'integer' as const, description: 'Maximum results (default 5).' },
} as const

interface SearchArgs {
  query: string
  limit?: number
}

/** Event type → kernel message role (drives hybrid role weighting). */
function roleOfEvent(event: SessionEvent): MessageRole | null {
  switch (event.type) {
    case 'user/message': return 'user'
    case 'assistant/message': return 'assistant'
    case 'tool/result': return 'tool'
    default: return null
  }
}

// The search corpus (block summaries + all shadowed originals) is a pure
// function of the append-only log: rebuild it once per log snapshot and reuse
// across searches until the next append (issue #133 — the per-call full
// rebuild re-extracted and re-counted every shadowed message on every search;
// the snapshot array is stable until the next append, see sessionEventsOf).
const searchDocsCache = new WeakMap<readonly SessionEvent[], SearchDoc[]>()

/**
 * Passage index granularity (issue: retrieval recall on long messages).
 *
 * A message body is one retrieval unit by default, but a single consumed turn
 * can be hundreds of kilobytes of prose. Scoring such a unit is fine; RETURNING
 * it is not — the preview is a small window around one query term, so a needle
 * three paragraphs away is invisible, and the only fallback (decompress the
 * whole message) floods the context. Passages split the same text into
 * paragraph-aligned ~{@link PASSAGE_TARGET_CHARS}-char retrieval units, so the
 * ranked unit and the reported window are the same span that holds the answer.
 *
 * This is ordinary passage indexing: no field extraction, no format rules, no
 * model call. Every passage carries its parent seq + block id, so
 * `decompress({ blockId, seq, query })` still recovers the surrounding original.
 */
const PASSAGE_TARGET_CHARS = 900
/** Soft ceiling: a passage stays a readable window, not a whole message. */
const PASSAGE_MAX_CHARS = 2400
/** Messages shorter than this stay one unit (no passage overhead). */
const PASSAGE_MIN_SPLIT = 1800

/**
 * Paragraph-aligned passages of one text, with their character offsets.
 *
 * Lines are the split unit (a paragraph, a table row, a code line). Lines are
 * accumulated until the passage would exceed the target; a single overlong line
 * is hard-split at the char ceiling so one pathological line cannot produce an
 * unreadable unit. Offsets are exact (`text.slice(start, start + len)`).
 */
export function splitPassages(text: string): Array<{ start: number; text: string }> {
  const parts: Array<{ start: number; text: string }> = []
  let offset = 0
  let buf = ''
  let bufStart = 0
  const flush = (): void => {
    if (buf.length === 0) return
    parts.push({ start: bufStart, text: buf })
    buf = ''
  }
  for (const line of text.split('\n')) {
    const lineStart = offset
    offset += line.length + 1
    if (line.length > PASSAGE_MAX_CHARS) {
      flush()
      for (let i = 0; i < line.length; i += PASSAGE_TARGET_CHARS) {
        parts.push({ start: lineStart + i, text: line.slice(i, i + PASSAGE_TARGET_CHARS) })
      }
      continue
    }
    if (buf.length > 0 && buf.length + line.length + 1 > PASSAGE_TARGET_CHARS) flush()
    if (buf.length === 0) bufStart = lineStart
    buf = buf.length === 0 ? line : `${buf}\n${line}`
  }
  flush()
  return parts
}

/**
 * Build the unified SearchDoc[] from the log: one block doc per ledger entry
 * (ref = compactionId, so `decompress({ blockId })` closes the loop) plus one
 * message doc per shadowed ORIGINAL (expanded through distilled parents; each
 * seq is claimed by the earliest/innermost block that covered it, mirroring
 * pi's owner map — decompress on that block recovers the original).
 *
 * Messages longer than {@link PASSAGE_MIN_SPLIT} are indexed as passages
 * (`seq 12#3`) instead of one unwieldy doc; the ref keeps the seq so the rank and
 * the recovery path stay the same, only the returned window shrinks to the span
 * that actually matched.
 *
 * Cached per log snapshot (see searchDocsCache). Exported for the issue #133
 * regression tests (not part of the public API — index.ts re-exports only).
 */
export function buildSearchDocs(session: Session): SearchDoc[] {
  const events = sessionEventsOf(session)
  const cached = searchDocsCache.get(events)
  if (cached !== undefined) return cached
  const ledger = rebuildBlockLedger(events)
  const extras = extrasOf(session)
  const docs: SearchDoc[] = []
  const claimed = new Set<number>()
  for (const block of ledger) {
    if (extras.retired.has(block.blockId)) continue
    const summary = extras.rewritten.get(block.blockId) ?? block.summary
    docs.push({
      kind: 'block',
      ref: block.blockId,
      text: summary,
      title: summary.slice(0, 60) || block.blockId,
      blockId: block.blockId,
      tier: block.tier,
      tokens: defaultCountTokens(summary),
    })
    for (const seq of expandShadowedSeqs(session, block.blockId)) {
      if (claimed.has(seq)) continue
      claimed.add(seq)
      const event = eventAtOf(session, seq)
      if (event === undefined) continue
      const role = roleOfEvent(event)
      const text = extractEventText(event)
      if (role === null || text.length === 0) continue
      if (text.length <= PASSAGE_MIN_SPLIT) {
        docs.push({
          kind: 'message',
          ref: `seq ${seq}`,
          text,
          title: `${role}: ${text.slice(0, 60)}`,
          role,
          blockId: block.blockId,
          tier: block.tier,
          tokens: defaultCountTokens(text),
        })
        continue
      }
      const passages = splitPassages(text)
      passages.forEach((passage, i) => {
        const head = passage.text.trim().slice(0, 60).replace(/\s+/g, ' ')
        docs.push({
          kind: 'message',
          ref: `seq ${seq}#${i + 1}`,
          text: passage.text,
          title: `${role} seq ${seq} passage ${i + 1}/${passages.length}: ${head}`,
          role,
          blockId: block.blockId,
          tier: block.tier,
          tokens: defaultCountTokens(passage.text),
        })
      })
    }
  }
  searchDocsCache.set(events, docs)
  return docs
}

/**
 * The window of `text` that best answers `query`: the span around a query term
 * that contains the MOST distinct query terms, not merely the first term found.
 *
 * First-match anchoring silently loses multi-term queries: a query that names a
 * region ("section 3") plus an item ("the retry budget") gets anchored on the
 * region, which sits far from the value, so the returned window shows prose and
 * hides the answer. Ranking candidate windows by distinct-term overlap is the
 * standard passage heuristic and uses nothing but the query the caller sent.
 */
function querySnippet(text: string, query: string, radius = 220): string | null {
  const lower = text.toLowerCase()
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter((term) => term.length >= 2))]
  if (terms.length === 0) return null
  const occurrences: Array<{ index: number; length: number }> = []
  for (const term of terms) {
    let from = 0
    for (;;) {
      const index = lower.indexOf(term, from)
      if (index < 0) break
      occurrences.push({ index, length: term.length })
      from = index + term.length
      if (occurrences.length > 400) break
    }
  }
  if (occurrences.length === 0) return null
  let best: { start: number; end: number; score: number } | null = null
  for (const anchor of occurrences) {
    const start = Math.max(0, anchor.index - radius)
    const end = Math.min(text.length, anchor.index + anchor.length + radius)
    const window = lower.slice(start, end)
    let score = 0
    for (const term of terms) if (window.includes(term)) score += 1
    if (best === null || score > best.score || (score === best.score && start < best.start)) {
      best = { start, end, score }
    }
  }
  const { start, end } = best!
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`
}

function handleSearch(env: ToolEnvironment, rawArgs: SearchArgs, exec: ToolRunContext): TextOutput {
  const args = unwrapEnvelope<SearchArgs>(rawArgs)
  const session = requireAgent(exec).session
  if (args.query.trim() === '') return { text: 'search_context: empty query (no matches)' }
  const docs = buildSearchDocs(session)
  // Trust the kernel: hybrid (0.7×BM25 stemmed + 0.3×fuzzy n-gram) is the
  // algorithm contract — no engine-side gate or threshold re-implements
  // search policy. Scores are surfaced so the model can judge a weak hit
  // (fuzzy-only tops out near 0.3).
  const results = searchBlocks(docs, args.query, { limit: args.limit ?? 5, previewLength: 160 })
  if (results.length === 0) return { text: `search_context: no matches for "${args.query}"` }
  const lines = results.map((r) => {
    const doc = docs.find((candidate) => candidate.ref === r.ref && candidate.kind === r.kind)
    const kind = r.kind === 'block'
      ? `block ${r.ref}`
      : `message ${r.ref} (${r.role ?? '?'}, in block ${r.blockId ?? '?'})`
    // A passage hit is already a readable window; show it whole instead of a
    // second 160-char crop that can drop the matched sentence's value.
    const body = doc !== undefined && r.kind === 'message' && doc.text.length <= PASSAGE_MAX_CHARS
      ? doc.text.trim().replace(/\s+/g, ' ')
      : null
    const snippet = body === null && doc !== undefined ? querySnippet(doc.text, args.query) : null
    const evidence = body ?? snippet
    return `  - ${kind} (score ${r.score.toFixed(2)}): ${r.preview}${evidence === null ? '' : `\n    match: ${evidence}`}`
  })
  return {
    text: `Matches for "${args.query}":\n${lines.join('\n')}\n\nRecover more: decompress({ blockId, seq }) for one message, or decompress({ blockId }) to page the block.`,
  }
}

/** acp_status drilldown passthrough (kernel buildStatusReport options). All
 *  keys optional — no args = overview. `view`/`tool`/`sort`/`limit` only have
 *  meaning under `scope:"uncompressed"` (`tool` narrows to `view:"messages"`;
 *  `sort:"age"` applies to `scope:"compressed"`); the kernel ignores them in
 *  overview mode (upstream status-tool docstring documented the same scope).
 *  DSH schema compiler: `string` + `enum` supported, no `required: true`
 *  anywhere → all optional (schema.js:192-210). */
const statusParameters = {
  scope: {
    type: 'string' as const,
    enum: ['compressed', 'uncompressed'] as const,
    description: 'Drilldown scope: "compressed" lists compressed blocks, "uncompressed" lists visible messages. Omit for the overview.',
  },
  view: {
    type: 'string' as const,
    enum: ['ranges', 'messages'] as const,
    description: 'Drilldown view under scope:"uncompressed": "ranges" merges visible messages into ranges (default), "messages" lists every message.',
  },
  tool: {
    type: 'string' as const,
    description: 'Filter drilldown rows to one tool name (scope:"uncompressed" + view:"messages" only).',
  },
  sort: {
    type: 'string' as const,
    enum: ['size', 'time', 'tool', 'age'] as const,
    description: 'Row order: size (default, most tokens first), time, tool; "age" applies to compressed blocks.',
  },
  limit: {
    type: 'integer' as const,
    description: 'Cap on rows or blocks shown (default 30).',
  },
}

interface StatusArgs {
  scope?: 'compressed' | 'uncompressed'
  view?: 'ranges' | 'messages'
  tool?: string
  sort?: 'size' | 'time' | 'tool' | 'age'
  limit?: number
}


export async function handleStatus(env: ToolEnvironment, rawArgs: StatusArgs, exec: ToolRunContext): Promise<TextOutput> {
  // The model channel may wrap ANY tool's args under `{ arguments: {…} }`;
  // peel it or drilldown params never reach buildStatusReport (live-verified
  // `{"arguments":{"scope":"compressed"}}` silently rendered the overview).
  const args = unwrapEnvelope<StatusArgs>(rawArgs)
  const agent = requireAgent(exec)
  const session = agent.session
  const state = env.store.stateFor(session)
  const surface = surfaceEventsOf(session)
  // One tool-call index for both projections below (P2-5): tool/result
  // toolName/toolCallId are backfilled from the assistant tool-calls.
  const toolNames = buildToolCallIndex(surface)
  const coreMessages = allLogMessages(session)
  const surfaceMessages = eventsToCoreMessages(surface, toolNames)
  const tokenCount = resolveTokenCount(agent, surfaceMessages)
  const window = await resolveEffectiveWindow(env, agent)
  const config = kernelConfigFor({ ...env, modelContextLimit: window.limit })
  // Run the same pipeline the context transform runs, so what acp_status
  // reports matches what the model actually receives. The returned turn.state
  // carries the freshly assigned refs; it is NOT persisted — acp_status is a
  // read-only view, and env.store.set would advance the nudge baseline a
  // second time in the same turn (design §6.1 P2-2).
  const turn = env.kernel.processTurn({ messages: coreMessages, state, config, tokenCount })
  // Status messages = visible surface EXCLUDING checkpoint summary nodes (P1-3).
  const statusMessages = eventsToCoreMessages(
    surface.filter((event) => isCheckpointNode(event) === false),
    toolNames,
  )
  // Upstream-aligned: the kernel renders the breakdown (percentages of the
  // VISIBLE total — no window semantics; drilldown scope/view/tool/sort/limit
  // pass through verbatim); the engine only appends the nudge decision line,
  // the DSH Surface anchor, and — in drilldown mode — the mN-vs-seq note.
  const report = buildStatusReport(turn.state, statusMessages, defaultCountTokens, args)
  const lines = [report]
  // Mirror upstream pi (`if (args.scope) return base`): a drilldown request
  // answers with the kernel report alone — the nudge decision line is an
  // overview concept. The Surface anchor stays in ALL modes: it is the model's
  // compressible-ref locator (design P2-1).
  if (args.scope === undefined) {
    const nudge = turn.nudge
    if (nudge !== undefined) {
      lines.push('', `Nudge: ${nudge.shouldInject ? 'ACTIVE' : 'idle'} — ${nudge.reason}`)
    }
    // Issue #60 P2: the model's only route to T2/T3 distillation is a LIVE
    // checkpoint seq — but acp_status (kernel buildStatusReport) is blind to
    // summary nodes (they are excluded as messages, rule 9) and shows only bN
    // refs. Append an engine-side mapping bN → checkpoint seq for ACTIVE
    // blocks (only active blocks are distillable). Appending is the
    // kernel-alignment contract: the kernel owns the report text, the engine
    // owns the wiring — this row is wiring, never a rewrite of the report.
    const checkpointRows = blockRegistry(session)
      .filter((entry) => entry.active && entry.summarySeq !== null)
      .map((entry) => `${entry.kernelBlockId} → seq ${entry.summarySeq}`)
    if (checkpointRows.length > 0) {
      lines.push('', `Checkpoint seqs (active blocks — compress a checkpoint seq to distill it): ${checkpointRows.join(', ')}`)
    }
    // Folded-message index: the model's deterministic route back into the log.
    //
    // Fuzzy ranking over a large corpus is probabilistic; navigation by
    // provenance is not. Each folded message gets one line — its seq, size, and
    // opening line (the text's own first line, no field extraction) — so the
    // reader can pick the message a question is about (a section name, a file
    // path, a command) and then jump straight into it with
    // `decompress({ seq, query })`. Ranked search stays for "I do not know
    // where this lives"; this index answers "I know where it lives".
    const foldedRows: string[] = []
    const foldedSeen = new Set<number>()
    for (const block of blockRegistry(session)) {
      if (!block.active) continue
      if (extrasOf(session).retired.has(block.blockId)) continue
      for (const seq of expandShadowedSeqs(session, block.blockId)) {
        if (foldedSeen.has(seq)) continue
        foldedSeen.add(seq)
        const event = eventAtOf(session, seq)
        if (event === undefined) continue
        const text = extractEventText(event)
        if (text.length === 0) continue
        const firstLine = text.split('\n').find((line) => line.trim().length > 0)?.trim() ?? ''
        const role = roleOfEvent(event) ?? event.type
        foldedRows.push(`  seq ${seq} ${role} ${(text.length / 1000).toFixed(0)}k · ${firstLine.slice(0, 96)}`)
      }
    }
    if (foldedRows.length > 0) {
      lines.push(
        '',
        `Folded messages (${foldedRows.length}) — open one with decompress({ seq }); add query to jump to a matching window:`,
        ...foldedRows.slice(0, 80),
      )
      if (foldedRows.length > 80) lines.push(`  … ${foldedRows.length - 80} more (narrow with search_context)`)
    }
    const rules = extrasOf(session).rules
    if (rules.size > 0) {
      lines.push('', `Rules recorded (${rules.size}) — keep them in mind:`, ...[...rules.entries()].map(([id, text]) => `  ${id}: ${text}`))
    }
    // Two calibers meet in this report: the pressure/nudge line is
    // provider-anchored (the session projection, where images and files carry
    // the live route's price) while the breakdown above is a text-only
    // estimate. They legitimately disagree on media-heavy sessions, and a model
    // reads that disagreement as a broken number unless it is told which is
    // which (issue #117). Emitted only when the surface actually carries media,
    // so a text-only session keeps the kernel report untouched.
    const mediaOnSurface = surface.some((event) => {
      const counts = attachmentsOfEvent(event)
      return counts.images + counts.files > 0
    })
    if (mediaOnSurface) {
      lines.push(
        '',
        'Note: the pressure line is provider-anchored (images/files priced by the live route); the breakdown above is a text-only estimate. They can differ on media-heavy sessions.',
      )
    }
  }
  lines.push('', `Surface: ${surfaceSummary(session)}`)
  // Drilldown rows carry kernel refs (mN, dense log-order ids) — compress
  // accepts them directly (handleCompress reverse-maps mN → live surface seq
  // via the current turn's messageRefs.byRef; issue #31). The Surface anchor
  // remains the model's compressible-seq locator for nudge-style ranges.
  if (args.scope === 'uncompressed') {
    lines.push('', 'Note: drilldown rows are kernel refs (mN) — feed them straight to compress (auto-mapped to the live surface seq); an unknown mN fails with guidance.')
  }
  return { text: lines.join('\n') }
}

/** Build the four ACP model tools bound to one engine. */
// ── Durable extras: rules, retired blocks, rewritten summaries ───────────────
//
// These are the `billion-context` parity tools (acp_rule / acp_retire /
// acp_restore / acp_rewrite). Their state is DERIVED from the append-only log:
// every action is a model tool call, so replaying the log reproduces the same
// rule set / retired set / override map after a resume. Nothing new is written
// into events (no format change), which keeps the released v0 reader happy.

interface AcpExtras {
  readonly rules: Map<string, string>
  readonly retired: Set<string>
  readonly rewritten: Map<string, string>
}

const extrasCache = new WeakMap<readonly SessionEvent[], AcpExtras>()

function newExtras(): AcpExtras {
  return { rules: new Map(), retired: new Set(), rewritten: new Map() }
}

function applyExtras(ex: AcpExtras, name: unknown, rawArgs: unknown): void {
  if (name !== 'acp_rule' && name !== 'acp_retire' && name !== 'acp_restore' && name !== 'acp_rewrite') return
  let args: Record<string, unknown>
  if (typeof rawArgs === 'string') {
    try { args = JSON.parse(rawArgs) as Record<string, unknown> } catch { return }
  } else if (rawArgs !== null && typeof rawArgs === 'object') {
    args = rawArgs as Record<string, unknown>
  } else return
  if (name === 'acp_rule') {
    const del = args.delete
    if (typeof del === 'string' && del !== '') { ex.rules.delete(del); return }
    const rule = args.rule
    if (typeof rule === 'string' && rule.trim() !== '') ex.rules.set(`r${ex.rules.size + 1}`, rule.trim())
    return
  }
  const blockId = args.blockId
  if (typeof blockId !== 'string' || blockId === '') return
  if (name === 'acp_retire') ex.retired.add(blockId)
  else if (name === 'acp_restore') ex.retired.delete(blockId)
  else if (name === 'acp_rewrite') {
    const summary = args.summary
    if (typeof summary === 'string' && summary.trim() !== '') ex.rewritten.set(blockId, summary)
  }
}

/** Derived state for one session snapshot (cached per snapshot). */
export function extrasOf(session: Session): AcpExtras {
  const events = sessionEventsOf(session)
  const cached = extrasCache.get(events)
  if (cached !== undefined) return cached
  const ex = newExtras()
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const data = event.data as unknown as { name?: unknown; arguments?: unknown }
    applyExtras(ex, data.name, data.arguments)
  }
  extrasCache.set(events, ex)
  return ex
}

function writeToolOutputFile(filePath: string, content: string, tool: string, okText: string): TextOutput {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content, 'utf8')
    return { text: okText }
  } catch (error) {
    return { text: `${tool}: could not write ${filePath}: ${errorMessage(error)}` }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Kernel diagnostics still name the removed `acp_status` model tool. Rewrite
 * those references to the surviving read-only route before the text reaches
 * the model, so an error never tells it to call a tool that does not exist.
 */
function modelFacingText(text: string): string {
  return text
    .replace(/\bRun acp_status\b/g, 'Call compress({ preview: true })')
    .replace(/\brun acp_status\b/g, 'call compress({ preview: true })')
    .replace(/\bacp_status\b/g, 'compress({ preview: true })')
}

// ── grep_context: regex / literal scan with exact counts ─────────────────────
const grepParameters = {
  pattern: { type: 'string' as const, required: true, description: 'Regex (or literal string with literal:true) to scan for inside folded messages.' },
  literal: { type: 'boolean' as const, description: 'Treat pattern as a plain substring instead of a regex (default false).' },
  ignoreCase: { type: 'boolean' as const, description: 'Case-insensitive matching (default false).' },
  blockId: { type: 'string' as const, description: 'Restrict the scan to one block (bN / compaction id / prefix).' },
  seq: { type: 'integer' as const, description: 'Restrict the scan to one message seq.' },
  countOnly: { type: 'boolean' as const, description: 'Return only the total count per message (cheap; no snippets).' },
  maxMatches: { type: 'integer' as const, description: 'Maximum snippets returned (default 20).' },
  context: { type: 'integer' as const, description: 'Characters of context around each match snippet (default 60).' },
} as const

interface GrepArgs {
  pattern: string
  literal?: boolean
  ignoreCase?: boolean
  blockId?: string
  seq?: number
  countOnly?: boolean
  maxMatches?: number
  context?: number
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function handleGrep(_env: ToolEnvironment, rawArgs: GrepArgs, exec: ToolRunContext): TextOutput {
  const args = unwrapEnvelope<GrepArgs>(rawArgs)
  const session = requireAgent(exec).session
  const ex = extrasOf(session)
  let seqs: number[]
  if (args.seq !== undefined) {
    seqs = [args.seq]
  } else if (args.blockId !== undefined && args.blockId !== '') {
    const blockId = resolveBlockId(session, args.blockId)
    if (blockId === null) return { text: `grep_context: block "${args.blockId}" not found (use a block id from a checkpoint pointer or search result)` }
    seqs = expandShadowedSeqs(session, blockId)
  } else {
    seqs = []
    for (const block of blockRegistry(session)) {
      if (!block.active || ex.retired.has(block.blockId)) continue
      for (const seq of expandShadowedSeqs(session, block.blockId)) seqs.push(seq)
    }
  }
  const uniqueSeqs = [...new Set(seqs)].sort((a, b) => a - b)
  let re: RegExp
  try {
    re = new RegExp(args.literal === true ? escapeRegex(args.pattern) : args.pattern, args.ignoreCase === true ? 'gi' : 'g')
  } catch (error) {
    return { text: `grep_context: invalid pattern: ${errorMessage(error)}` }
  }
  if (re.source === '') return { text: 'grep_context: empty pattern' }
  const ctxRadius = Math.max(0, Math.min(args.context ?? 60, 400))
  const maxMatches = Math.max(1, Math.min(args.maxMatches ?? 20, 200))
  let total = 0
  const perMessage: string[] = []
  const snippets: string[] = []
  for (const seq of uniqueSeqs) {
    const event = eventAtOf(session, seq)
    if (event === undefined) continue
    const text = extractEventText(event)
    if (text.length === 0) continue
    re.lastIndex = 0
    let count = 0
    const local: string[] = []
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      count += 1
      if (snippets.length < maxMatches && args.countOnly !== true) {
        const start = Math.max(0, m.index - ctxRadius)
        const end = Math.min(text.length, m.index + m[0].length + ctxRadius)
        local.push(`[seq ${seq} @ chars ${m.index}-${m.index + m[0].length}] …${text.slice(start, end).replace(/\s+/g, ' ')}…`)
      }
      if (m[0].length === 0) re.lastIndex += 1
      if (count > 100000) break
    }
    if (count === 0) continue
    total += count
    perMessage.push(`seq ${seq}: ${count}`)
    for (const line of local) if (snippets.length < maxMatches) snippets.push(line)
  }
  const header = `grep_context: pattern ${JSON.stringify(args.pattern)} matched ${total} time(s) across ${perMessage.length} message(s).`
  if (total === 0) return { text: header }
  const lines: string[] = [header, `Per message: ${perMessage.join(', ')}`]
  if (args.countOnly !== true) {
    lines.push(`Matches (first ${snippets.length}):`, ...snippets)
  }
  return { text: lines.join('\n') }
}

// ── acp_retrieve: fetch one stored ref back (seq / block id) ─────────────────
const retrieveParameters = {
  ref: { type: 'string' as const, required: true, description: 'Ref to fetch: `seq N` / `N` for one message, or a block id (bN / compaction id / prefix) for a whole block.' },
  toFile: { type: 'string' as const, description: 'Write the fetched text to this path instead of returning it inline; the result then carries the path.' },
  maxChars: { type: 'integer' as const, description: 'Inline cap (default 24000 chars; the full text is written when toFile is set).' },
} as const

interface RetrieveArgs { ref: string; toFile?: string; maxChars?: number }

function handleRetrieve(_env: ToolEnvironment, rawArgs: RetrieveArgs, exec: ToolRunContext): TextOutput {
  const args = unwrapEnvelope<RetrieveArgs>(rawArgs)
  const session = requireAgent(exec).session
  const ref = args.ref.trim()
  const seqMatch = /^(?:seq\s*)?(\d+)(?:[#:].*)?$/i.exec(ref)
  let text: string | null = null
  let label = ref
  if (seqMatch !== null) {
    const seq = Number(seqMatch[1])
    const event = eventAtOf(session, seq)
    if (event === undefined) return { text: `acp_retrieve: seq ${seq} not found` }
    text = extractEventText(event)
    if (text.length === 0) return { text: `acp_retrieve: seq ${seq} has no text content` }
    label = `seq ${seq}`
  } else {
    const blockId = resolveBlockId(session, ref)
    if (blockId === null) return { text: `acp_retrieve: ref "${args.ref}" not found (use a seq N or a block id from a checkpoint pointer or search result)` }
    const ex = extrasOf(session)
    const parts: string[] = []
    for (const seq of expandShadowedSeqs(session, blockId)) {
      const event = eventAtOf(session, seq)
      if (event === undefined) continue
      const t = extractEventText(event)
      if (t.length > 0) parts.push(`[seq ${seq}] ${t}`)
    }
    text = parts.join('\n\n')
    label = `block ${blockId}`
    if (text.length === 0) return { text: `acp_retrieve: block ${blockId} has no text content` }
    if (ex.rewritten.has(blockId)) text = `(rewritten summary)\n${ex.rewritten.get(blockId)}\n\n${text}`
  }
  if (args.toFile !== undefined && args.toFile !== '') {
    return writeToolOutputFile(args.toFile, text, 'acp_retrieve', `acp_retrieve: ${label} -> ${args.toFile} (${text.length} chars).`)
  }
  const maxChars = Math.max(500, Math.min(args.maxChars ?? 24000, 200000))
  const truncated = text.length > maxChars
  return { text: `${label} (${text.length} chars):\n${text.slice(0, maxChars)}${truncated ? `\n… (truncated at ${maxChars}; pass toFile to export all)` : ''}` }
}

// ── acp_rule: durable rules that survive folds ───────────────────────────────
const ruleParameters = {
  rule: { type: 'string' as const, description: 'The rule text to keep (e.g. "Always report file paths relative to the repo root").' },
  delete: { type: 'string' as const, description: 'Id of a rule to remove instead of adding one.' },
} as const

interface RuleArgs { rule?: string; delete?: string }

function handleRule(_env: ToolEnvironment, rawArgs: RuleArgs, exec: ToolRunContext): TextOutput {
  const args = unwrapEnvelope<RuleArgs>(rawArgs)
  const session = requireAgent(exec).session
  const ex = extrasOf(session)
  if (args.delete !== undefined && args.delete !== '') {
    if (!ex.rules.has(args.delete)) return { text: `acp_rule: no rule "${args.delete}" (ids: ${[...ex.rules.keys()].join(', ') || 'none'})` }
    return { text: `acp_rule: removed ${args.delete}.` }
  }
  if (args.rule === undefined || args.rule.trim() === '') return { text: 'acp_rule: provide a rule to record, or delete:<id>.' }
  const id = `r${ex.rules.size + 1}`
  return { text: `acp_rule: recorded ${id}: ${args.rule.trim().slice(0, 500)}` }
}

// ── absorb: fold everything eligible now ────────────────────────────────────
function handleAbsorb(env: ToolEnvironment, _rawArgs: Record<string, unknown>, exec: ToolRunContext): Promise<TextOutput> {
  const agent = requireAgent(exec)
  if (env.foldNow === undefined) return Promise.resolve({ text: 'absorb: folding is not available in this host' })
  return env.foldNow(agent, exec.signal).then((result) => {
    if (result === null) return { text: 'absorb: nothing foldable right now (only the current turn is left).' }
    return { text: `absorb: folded ${result.shadowedSeqs.length} message(s) into a compiled checkpoint${result.summarySeq === undefined ? '' : ` (seq ${result.summarySeq})`}.` }
  }, (error: unknown) => ({ text: `absorb: could not fold: ${errorMessage(error)}` }))
}

// ── acp_retire / acp_restore / acp_rewrite: block-level ops ─────────────────
const blockOpParameters = {
  blockId: { type: 'string' as const, required: true, description: 'Block to operate on: kernel ref bN, compaction id, or id prefix.' },
  summary: { type: 'string' as const, description: 'acp_rewrite only: the replacement summary text.' },
} as const

interface BlockOpArgs { blockId: string; summary?: string }

function handleBlockOp(kind: 'retire' | 'restore' | 'rewrite', rawArgs: BlockOpArgs, exec: ToolRunContext): TextOutput {
  const args = unwrapEnvelope<BlockOpArgs>(rawArgs)
  const session = requireAgent(exec).session
  const blockId = resolveBlockId(session, args.blockId)
  if (blockId === null) return { text: `acp_${kind}: block "${args.blockId}" not found (call compress({ preview: true }) for the active block list)` }
  const ex = extrasOf(session)
  if (kind === 'retire') {
    if (ex.retired.has(blockId)) return { text: `acp_retire: block ${blockId} is already retired.` }
    return { text: `acp_retire: block ${blockId} will be hidden from search, status and the folded index from the next tool call on.` }
  }
  if (kind === 'restore') {
    if (!ex.retired.has(blockId)) return { text: `acp_restore: block ${blockId} is not retired.` }
    return { text: `acp_restore: block ${blockId} is visible again.` }
  }
  if (args.summary === undefined || args.summary.trim() === '') return { text: 'acp_rewrite: provide summary text.' }
  return { text: `acp_rewrite: summary override recorded for block ${blockId}.` }
}

// ── acp_cache: a compact cache / surface report ─────────────────────────────
export function handleCacheReport(env: ToolEnvironment, exec: ToolRunContext): Promise<TextOutput> {
  const agent = requireAgent(exec)
  const session = agent.session
  const events = sessionEventsOf(session)
  const surface = surfaceEventsOf(session)
  const blocks = blockRegistry(session)
  const ex = extrasOf(session)
  const active = blocks.filter((b) => b.active && !ex.retired.has(b.blockId))
  const checkpoints = surface.filter((event) => event.type === 'compaction/summary').length
  const lines = [
    'acp_cache: surface/cache-relevant structure (this host is in-process; there is no wire cache to reconcile)',
    `  surface messages: ${surface.length} · checkpoint nodes on the surface: ${checkpoints}`,
    `  blocks: ${blocks.length} total, ${active.length} active (${ex.retired.size} retired, ${ex.rewritten.size} rewritten)`,
    `  rules recorded: ${ex.rules.size}`,
    `  events in log: ${events.length}`,
    '  note: the prefix cache is owned by the model route; folding rewrites the surface prefix and therefore invalidates it. The /acp command shows the token breakdown.',
  ]
  return Promise.resolve({ text: lines.join('\n') })
}

// ── acp_read_original_image: return the original media blocks of a block ────
const originalImageParameters = {
  blockId: { type: 'string' as const, required: true, description: 'Block whose original image/file attachments to return (bN / compaction id / prefix).' },
} as const

interface OriginalImageArgs { blockId: string }

function handleOriginalImage(rawArgs: OriginalImageArgs, exec: ToolRunContext): { text: string; media?: Array<Record<string, never>> } {
  const args = unwrapEnvelope<OriginalImageArgs>(rawArgs)
  const session = requireAgent(exec).session
  const blockId = resolveBlockId(session, args.blockId)
  if (blockId === null) return { text: `acp_read_original_image: block "${args.blockId}" not found (call compress({ preview: true }) for the active block list)` }
  const media = mediaBlocksOfSeqs(session, expandShadowedSeqs(session, blockId))
  if (media.length === 0) return { text: `acp_read_original_image: block ${blockId} has no original image/file attachments` }
  return { text: `acp_read_original_image: ${media.length} original attachment block(s) from ${blockId}`, media: media as unknown as Array<Record<string, never>> }
}

export function makeTools(env: ToolEnvironment): ToolDefinition[] {
  const prompts = DEFAULT_PROMPTS
  return [
    defineTool({
      name: 'compress',
      description: prompts.tools.compress,
      parameters: compressParameters,
      output: textOutput(),
      async execute(args, exec) {
        return handleCompress(env, args as CompressArgs, exec)
      },
    }),
    defineTool({
      name: 'decompress',
      description: prompts.tools.decompress,
      parameters: decompressParameters,
      output: textOutput(),
      execute(args, exec) {
        return Promise.resolve(handleDecompress(env, args as DecompressArgs, exec))
      },
    }),
    defineTool({
      name: 'search_context',
      description: prompts.tools.searchContext,
      parameters: searchParameters,
      output: textOutput(),
      execute(args, exec) {
        return Promise.resolve(handleSearch(env, args as SearchArgs, exec))
      },
    }),
    defineTool({
      name: 'grep_context',
      description: prompts.tools.grepContext,
      parameters: grepParameters,
      output: textOutput(),
      execute(args, exec) {
        return Promise.resolve(handleGrep(env, args as GrepArgs, exec))
      },
    }),
  ]
}
