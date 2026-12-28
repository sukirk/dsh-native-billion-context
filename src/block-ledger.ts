/**
 * durable block-ledger encoding inside `compaction/summary`.
 *
 * The frozen released-v0 reader (`@deepseek-ai/dsh-session-format-v0-to-v1`)
 * validates every `compaction/summary` payload against an EXACT member
 * allow-list and rejects the first member outside it (issue #141). The six ACP
 * tier/lineage fields used to be written as top-level members, which bricked
 * every pre-upgrade v0 session log the moment the host switched to that
 * reader.
 *
 * The fix moves those fields OUT of the top-level members and INTO the already
 * admitted optional `rawOutput` member, as one text content block carrying a
 * namespaced JSON object. The frozen reader sees only admitted members; the
 * namespaced payload survives losslessly and round-trips back through
 * {@link decodeAcpBlockLedger}. `compaction/*` events are log-only, so this
 * block is inert to the model and to surface derivation — pure durable storage.
 *
 * Decode is strict on the marker/version but lenient per-field, and it NEVER
 * throws: an unknown/absent marker or a future version yields "no ledger data"
 * (the caller falls back to tier-1 reconstruction). Old files and future format
 * generations must degrade, not brick.
 * @module dsh-native-billion-context/block-ledger
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Marker key identifying an ACP block-ledger payload inside a `compaction/summary` rawOutput text block. */
export const ACP_BLOCK_LEDGER_MARKER = '$dshAcpBlockLedger'
/** Current block-ledger payload version. Bump (and add a legacy reader) when the shape changes. */
export const ACP_BLOCK_LEDGER_VERSION = 1
/** Hard cap for a sticky anchor (~300–400 tokens at the host's 4 chars/token heuristic). */
export const MAX_ANCHOR_CHARS = 1200


/**
 * Deterministic sticky anchor fallback when neither the model nor the parents
 * supplied one. Keeps the highest-value explicit facts visible after a rollup:
 * open objectives, the TASK line, the FACTS index, or (for engine checkpoints)
 * the user requests and child pointer rows. Always bounded and one line.
 */
export function deriveBlockAnchor(summary: string): string | undefined {
  if (typeof summary !== 'string' || summary.trim() === '') return undefined
  const raw = summary.split('\n').map((line) => line.trim()).filter((line) => (
    line !== '' && line !== '<compacted-summary>' && line !== '</compacted-summary>'
    && line !== '<compiled-checkpoint>' && line !== '</compiled-checkpoint>'
  ))
  // Only model-written summaries carry a FACTS index. Engine checkpoints are
  // already pointer rows (and rollups already inline every child pointer), so
  // deriving a synthetic anchor for them would only grow the rollup.
  const factsAt = raw.findIndex((line) => /^FACTS:\s*/i.test(line))
  if (factsAt < 0) return undefined
  const picked: string[] = []
  for (const line of raw) {
    if (/^(?:TASK AS OF THIS BLOCK:|Open objectives:)/i.test(line)) picked.push(line)
  }
  for (const line of raw.slice(factsAt + 1)) {
    if (/^\[.*(?:summary|checkpoint)|^Source:/i.test(line)) continue
    if (/^none$/i.test(line)) continue
    picked.push(line)
  }
  if (picked.length === 0) return undefined
  return normalizeBlockAnchor(picked.join(' | '))
}

/** Collapse a sticky anchor to one bounded line so a parent rollup cannot be padded or broken. */
export function normalizeBlockAnchor(anchor: unknown): string | undefined {
  if (typeof anchor !== 'string') return undefined
  const flat = anchor.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length <= MAX_ANCHOR_CHARS ? flat : `${flat.slice(0, MAX_ANCHOR_CHARS - 1).trimEnd()}…`
}

/** Split a shared character budget across anchors, redistributing unused space from short ones. */
function allocateAnchorBudget(lengths: readonly number[], budget: number): number[] {
  const caps = lengths.map(() => 0)
  let pending = lengths.map((len, idx) => ({ idx, len }))
  let remaining = Math.max(1, budget)
  while (pending.length > 0) {
    const fair = Math.floor(remaining / pending.length)
    let consumedShort = false
    const next = []
    for (const item of pending) {
      if (item.len <= fair) {
        caps[item.idx] = item.len
        remaining -= item.len
        consumedShort = true
      } else {
        next.push(item)
      }
    }
    pending = next
    if (!consumedShort && pending.length > 0) {
      const extra = remaining - fair * pending.length
      pending.forEach((item, i) => {
        caps[item.idx] = Math.max(1, fair + (i < extra ? 1 : 0))
      })
      break
    }
  }
  return caps
}

function clipAnchor(anchor: string, cap: number): string {
  if (anchor.length <= cap) return anchor
  if (cap <= 1) return '…'
  return `${anchor.slice(0, cap - 1).trimEnd()}…`
}

/**
 * Join several labelled anchors (parents, or rollup children) under the
 * one-line anchor cap while guaranteeing every label keeps a visible slice.
 * A long first parent can therefore never evict the second parent's anchor.
 */
export function joinBlockAnchors(parts: readonly { label: string; anchor: string }[]): string | undefined {
  const flat = parts.flatMap((part) => {
    const anchor = part.anchor.replace(/\s+/g, ' ').trim()
    return anchor === '' ? [] : [{ label: part.label, anchor }]
  })
  if (flat.length === 0) return undefined
  if (flat.length === 1) return normalizeBlockAnchor(`${flat[0]!.label}: ${flat[0]!.anchor}`)
  const separator = ' | '
  const prefixChars = flat.reduce((sum, part) => sum + `${part.label}: `.length, 0)
  const budget = MAX_ANCHOR_CHARS - separator.length * (flat.length - 1) - prefixChars
  const caps = allocateAnchorBudget(flat.map((part) => part.anchor.length), budget)
  const joined = flat
    .map((part, i) => `${part.label}: ${clipAnchor(part.anchor, caps[i]!)}`)
    .join(separator)
  return joined.length <= MAX_ANCHOR_CHARS ? joined : `${joined.slice(0, MAX_ANCHOR_CHARS - 1).trimEnd()}…`
}

/**
 * The ACP tier/lineage fields carried durably per compressed block so a
 * restarted engine rehydrates the SAME kernel blocks (tier, lineage, coverage)
 * instead of collapsing everything to tier 1, plus verified readings.
 */
export interface AcpBlockLedgerPayload {
  /** Compression tier: 1 (message range), 2 (distills tier-1), 3 (distills tier-2). */
  readonly tier?: 1 | 2 | 3
  /** The acp-kernel block id (`bN`) created for this transaction. */
  readonly kernelBlockId?: string
  /** Short block label (kernel `CompressionBlock.topic`). */
  readonly topic?: string
  /**
   * Groups the blocks created by one `compress` tool call. The browser half
   * uses it to render one disclosure row for a batched call instead of one
   * row per block. Absent on legacy blocks (each renders on its own).
   */
  readonly batchId?: string
  /** Durable compaction ids of the blocks distilled into this one. */
  readonly parentBlockIds?: readonly string[]
  /** The kernel block's direct message ids at creation (raw CoreMessage ids). */
  readonly directMessageIds?: readonly string[]
  /** The kernel block's effective message ids at creation (raw CoreMessage ids). */
  readonly effectiveMessageIds?: readonly string[]
  /** acceptance readings already green before compression (e.g. "t0-fastpath 8/8"). */
  readonly verifiedReadings?: readonly string[]
  /** Total tokens of the original raw messages covered by this block (for rollups). */
  readonly effectiveTokenCount?: number
  /**
   * What the summary was allowed to read when it was written. `range-only`
   * summaries were compiled from the folded span alone and are safe to
   * materialize into an earlier fork; `conversation` summaries used the live
   * conversation and must never be injected across an earlier boundary.
   * Absent on legacy blocks (treated as conversation).
   */
  readonly summaryScope?: 'range-only' | 'conversation'
  /**
   * Sticky semantic anchor for rollup: a compact (≈200–400 tokens) digest of
   * the outcome, open items, and exact identifiers that must survive when a
   * parent rollup hides this block's summary. Inlined under the child pointer.
   */
  readonly anchor?: string
  /** Producer of this block: model compress, deterministic engine, or Timeline. */
  readonly origin?: 'model' | 'engine' | 'timeline'
  /** What triggered the fold (explicit call, pressure, overflow, rollup, manual, task boundary). */
  readonly trigger?: 'explicit' | 'pressure' | 'overflow' | 'rollup' | 'manual' | 'task-boundary'
  /** Timeline task ids this block is associated with (future TimelineFold wiring). */
  readonly taskRefs?: readonly string[]
}

/** True only for an array whose every element is a string. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * Encode the block-ledger fields as a single text content block whose text is a
 * namespaced JSON object. The marker + version are always present so decode can
 * recognise the payload; empty/absent fields are omitted to keep it minimal.
 * The offline recovery normalizer reuses this exact encoder so rescued files
 * match what a live engine writes (no shape drift).
 */
export function encodeAcpBlockLedger(payload: AcpBlockLedgerPayload): ContentBlock[] {
  const obj: Record<string, unknown> = { [ACP_BLOCK_LEDGER_MARKER]: ACP_BLOCK_LEDGER_VERSION }
  if (payload.tier !== undefined) obj.tier = payload.tier
  if (payload.kernelBlockId !== undefined) obj.kernelBlockId = payload.kernelBlockId
  if (payload.topic !== undefined) obj.topic = payload.topic
  if (payload.batchId !== undefined) obj.batchId = payload.batchId
  if (payload.parentBlockIds !== undefined && payload.parentBlockIds.length > 0) {
    obj.parentBlockIds = [...payload.parentBlockIds]
  }
  if (payload.directMessageIds !== undefined) obj.directMessageIds = [...payload.directMessageIds]
  if (payload.effectiveMessageIds !== undefined) obj.effectiveMessageIds = [...payload.effectiveMessageIds]
  if (payload.verifiedReadings !== undefined && payload.verifiedReadings.length > 0) {
    obj.verifiedReadings = [...payload.verifiedReadings]
  }
  if (typeof payload.effectiveTokenCount === 'number' && Number.isFinite(payload.effectiveTokenCount) && payload.effectiveTokenCount > 0) {
    obj.effectiveTokenCount = Math.round(payload.effectiveTokenCount)
  }
  if (payload.summaryScope !== undefined) obj.summaryScope = payload.summaryScope
  const anchor = normalizeBlockAnchor(payload.anchor)
  if (anchor !== undefined) obj.anchor = anchor
  if (payload.origin !== undefined) obj.origin = payload.origin
  if (payload.trigger !== undefined) obj.trigger = payload.trigger
  if (payload.taskRefs !== undefined && payload.taskRefs.length > 0) obj.taskRefs = [...payload.taskRefs]
  return [{ type: 'text', text: JSON.stringify(obj) }]
}

/**
 * Decode + validate the block-ledger payload out of a `compaction/summary`
 * `rawOutput` value read back from the log. Scans the content blocks for the
 * namespaced JSON object, checks the marker/version strictly, accepts each field
 * only if well-typed, and returns `{}` (no ledger data) on ANY problem — it
 * never throws, because old files and future format generations must degrade to
 * the tier-1 fallback rather than brick the session.
 */
export function decodeAcpBlockLedger(rawOutput: unknown): AcpBlockLedgerPayload {
  try {
    if (!Array.isArray(rawOutput)) return {}
    for (const block of rawOutput) {
      if (block === null || typeof block !== 'object') continue
      const candidate = block as { type?: unknown; text?: unknown }
      if (candidate.type !== 'text' || typeof candidate.text !== 'string') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(candidate.text)
      } catch {
        continue // not JSON — not our payload; keep scanning
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const record = parsed as Record<string, unknown>
      if (record[ACP_BLOCK_LEDGER_MARKER] !== ACP_BLOCK_LEDGER_VERSION) continue
      // Mutable accumulator (the public payload type is readonly); returning it
      // satisfies AcpBlockLedgerPayload because mutable props are assignable to readonly.
       const result: {
         tier?: 1 | 2 | 3
         kernelBlockId?: string
         topic?: string
         batchId?: string
         parentBlockIds?: string[]
         directMessageIds?: string[]
         effectiveMessageIds?: string[]
         verifiedReadings?: string[]
         effectiveTokenCount?: number
         summaryScope?: 'range-only' | 'conversation'
         anchor?: string
         origin?: 'model' | 'engine' | 'timeline'
         trigger?: 'explicit' | 'pressure' | 'overflow' | 'rollup' | 'manual' | 'task-boundary'
         taskRefs?: string[]
       } = {}
       if (record.tier === 1 || record.tier === 2 || record.tier === 3) result.tier = record.tier
       if (typeof record.kernelBlockId === 'string') result.kernelBlockId = record.kernelBlockId
       if (typeof record.topic === 'string') result.topic = record.topic
       if (typeof record.batchId === 'string') result.batchId = record.batchId
       if (isStringArray(record.parentBlockIds)) result.parentBlockIds = [...record.parentBlockIds]
       if (isStringArray(record.directMessageIds)) result.directMessageIds = [...record.directMessageIds]
       if (isStringArray(record.effectiveMessageIds)) result.effectiveMessageIds = [...record.effectiveMessageIds]
       if (isStringArray(record.verifiedReadings)) result.verifiedReadings = [...record.verifiedReadings]
       if (typeof record.effectiveTokenCount === 'number' && Number.isFinite(record.effectiveTokenCount) && record.effectiveTokenCount > 0) {
         result.effectiveTokenCount = Math.round(record.effectiveTokenCount)
       }
       if (record.summaryScope === 'range-only' || record.summaryScope === 'conversation') result.summaryScope = record.summaryScope
       const anchor = normalizeBlockAnchor(record.anchor)
       if (anchor !== undefined) result.anchor = anchor
       if (record.origin === 'model' || record.origin === 'engine' || record.origin === 'timeline') result.origin = record.origin
       if (record.trigger === 'explicit' || record.trigger === 'pressure' || record.trigger === 'overflow'
         || record.trigger === 'rollup' || record.trigger === 'manual' || record.trigger === 'task-boundary') result.trigger = record.trigger
       if (isStringArray(record.taskRefs)) result.taskRefs = [...record.taskRefs]
       return result
    }
    return {}
  } catch {
    return {}
  }
}
