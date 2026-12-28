/**
 * Manual-compaction range selection and deterministic checkpoint compilation.
 *
 * The model-driven `compress` path keeps the kernel's nudge table. `/compact`
 * and provider-confirmed overflow recovery cannot depend on that table: a
 * short or image-heavy session may have no nudge range, and the kernel's
 * protected zone must never be bypassed by folding the system head. This module
 * therefore owns the explicit-fold policy:
 *
 * - select a head-anchored, tool-pair-balanced range while retaining the most
 *   recent turn(s), like VCC;
 * - compile the shadowed span into a compact, seq-pointered view using only
 *   original text, with no model call.
 *
 * The originals stay in the append-only session log. The compiled view is a
 * retrieval aid, not a rewrite of history.
 * @module dsh-native-billion-context/selection
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { defaultCountTokens } from 'acp-kernel'
import { eventAtOf, sessionEventsOf } from './session-events.ts'
import { attachmentsOfEvent, checkpointCompactionIdOf, extractEventText, isCheckpointNode } from './messages.ts'

/** One surface node with the token price used to choose the retained tail. */
export interface PricedSurfaceNode {
  readonly seq: number
  readonly tokens: number
}

/** Inclusive surface span selected for one explicit fold. */
export interface SelectedSurfaceRange {
  readonly start: number
  readonly end: number
}

/** Contiguous leading run of checkpoint carriers eligible for a flat rollup. */
export interface SelectedCheckpointRollupRange {
  readonly start: number
  readonly end: number
  readonly shadowedSeqs: number[]
}

/** Durable metadata describing one existing checkpoint block for pointer rendering. */
export interface CheckpointBlockMeta {
  readonly kernelBlockId: string
  readonly blockId: string
  readonly tier: 1 | 2 | 3
  readonly topic: string
  readonly items: number
  readonly tokens: number
  readonly range?: string
  /** Sticky semantic anchor carried in the durable ledger (inlined on rollup). */
  readonly anchor?: string
}

/** Optional compile controls (backwards-compatible with bare `maxChars`). */
export interface CompileCheckpointOptions {
  readonly maxChars?: number
  readonly topic?: string
  readonly kernelBlockId?: string
  readonly blockBySeq?: ReadonlyMap<number, CheckpointBlockMeta>
}

/** One child block line inside a flat pointer-only rollup checkpoint. */
export interface RollupChildEntry {
  readonly kernelBlockId: string
  readonly summarySeq: number
  readonly tier: 1 | 2 | 3
  readonly topic: string
  readonly items: number
  readonly tokens: number
  readonly range: string
  /** Sticky semantic anchor inlined under this child's pointer (bounded). */
  readonly anchor?: string
}

export interface CompileRollupOptions {
  readonly topic?: string
  readonly kernelBlockId?: string
  readonly tier?: 1 | 2 | 3
  readonly maxChars?: number
}

/** Maximum number of flat checkpoint carriers retained on the surface before auto-rollup. */
export const MAX_FLAT_CHECKPOINTS = 10
/** Maximum number of oldest checkpoints folded into one flat rollup block per pass. */
export const MAX_ROLLUP_BATCH = 8
/** Minimum raw messages required for an automatic pressure fold (skips tiny fragments). */
export const MIN_AUTOFOLD_MESSAGES = 3
/** Minimum estimated tokens required for an automatic pressure fold (avoids KV-cache thrashing). */
export const MIN_AUTOFOLD_TOKENS = 4_000
/** Minimum net token savings required for a non-overflow fold. */
export const MIN_FOLD_NET_SAVINGS_TOKENS = 2_000
/** Maximum summary/shadowed token ratio allowed for a non-overflow fold. */
export const MAX_FOLD_SUMMARY_RATIO = 0.6
/** Default hard character cap for deterministic compiled checkpoints. */
export const DEFAULT_CHECKPOINT_MAX_CHARS = 4_800

/** Optional selection constraints for {@link selectCompactableRange}. */
export interface SelectCompactableOptions {
  /** Minimum number of raw surface nodes required in the selected run (default 1). */
  readonly minMessages?: number
  /** Minimum estimated tokens required in the selected run (default 0). */
  readonly minTokens?: number
  /** Pick the earliest qualifying run (`first`) or the highest-token run (`largest`). */
  readonly strategy?: 'first' | 'largest'
}

/** True when a user/message event is an ACP pressure nudge (injected context reminder, not user text). */
export function isAcpNudgeEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const data = event.data as { source?: { kind?: unknown } }
  if (data.source?.kind === 'plugin:acp-nudge') return true
  const text = extractEventText(event).trimStart()
  return text.startsWith('⚠️ Context limit reached')
}

/** True when a user/message event came directly from the human user. */
function isRealUserMessage(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const data = event.data as { source?: { kind?: unknown } }
  return data.source?.kind === 'user'
}

/** Turn number for every surface node, using the durable `turn/start` markers. */
function surfaceTurns(session: Session, nodes: readonly number[]): number[] {
  const events = sessionEventsOf(session)
  const hasTurnStarts = events.some(event => event.type === 'turn/start')
  const turnOfSeq = new Map<number, number>()
  let turn = 0
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn = event.data.turn
    } else if (!hasTurnStarts && event.type === 'user/message'
      && (event.data as { source?: { kind?: string } }).source?.kind === 'user') {
      turn += 1
    }
    if (isCheckpointNode(event)) {
      // A checkpoint replaces EARLIER turns even though its replacement node
      // is appended with a seq inside the current turn; treat it as turn 0 so
      // it never pins older history into the retained latest turn.
      turnOfSeq.set(event.seq, 0)
      continue
    }
    turnOfSeq.set(event.seq, turn)
  }
  return nodes.map(seq => turnOfSeq.get(seq) ?? 0)
}

function turnStartIndex(turns: readonly number[], index: number): number {
  const turn = turns[index]
  let start = index
  while (start > 0 && turns[start - 1] === turn) start -= 1
  return start
}

/**
 * Price the current surface for selection. The host token meter is not needed:
 * the selector only needs relative node sizes, and the structural estimate is
 * the same fallback the kernel uses when no routed price exists.
 */
export function priceSurface(session: Session): PricedSurfaceNode[] {
  return session.surface.nodes.map((seq) => {
    const event = eventAtOf(session, seq)
    const text = event === undefined ? '' : extractEventText(event)
    const attachments = event === undefined ? { images: 0, files: 0 } : attachmentsOfEvent(event)
    return {
      seq,
      tokens: Math.max(1, defaultCountTokens(text) + (attachments.images + attachments.files) * 1500),
    }
  })
}

/**
 * Select the next head-anchored range, retaining recent whole turns.
 *
 * Mirrors the VCC policy:
 * - `retainTokens > 0` is a hard ceiling; whole recent turns are kept while
 *   they fit, then the newest node suffix that fits;
 * - `retainTokens === 0` keeps exactly `retainTurns` complete recent turns;
 * - the range starts after a system/message head and never splits a tool pair.
 *
 * @param session - session supplying the authoritative surface.
 * @param retainTurns - preferred complete recent turns to keep (>= 1).
 * @param retainTokens - hard retained-token ceiling; 0 keeps only the turns.
 * @returns the inclusive surface range, or null when no safe prefix exists.
 */
export function selectCompactableRange(
  session: Session,
  retainTurns = 1,
  retainTokens = 0,
  options: SelectCompactableOptions = {},
): SelectedSurfaceRange | null {
  const minMessages = Math.max(1, options.minMessages ?? 1)
  const minTokens = Math.max(0, options.minTokens ?? 0)
  const strategy = options.strategy ?? 'first'
  const keepFromIdx = retainedBoundaryIndex(session, retainTurns, retainTokens)
  if (keepFromIdx === null) return null
  const priced = priceSurface(session)
  const nodes = session.surface.nodes
  const scanStart = eventAtOf(session, nodes[0]!)?.type === 'system/message' ? 1 : 0
  if (keepFromIdx <= scanStart) return null

  // Flat immutable blocks (plan 3): partition the foldable prefix on existing
  // checkpoint carriers so we never re-wrap old checkpoints into Russian dolls,
  // and skip micro-fragments below the caller's thresholds.
  const candidates: Array<{ start: number; end: number; tokens: number }> = []
  let idx = scanStart
  while (idx < keepFromIdx) {
    const event = eventAtOf(session, nodes[idx]!)
    if (event !== undefined && isCheckpointNode(event)) {
      idx += 1
      continue
    }
    const runStart = idx
    while (idx < keepFromIdx) {
      const cur = eventAtOf(session, nodes[idx]!)
      if (cur !== undefined && isCheckpointNode(cur)) break
      idx += 1
    }
    let startIdx = runStart
    let endIdx = idx - 1
    while (startIdx <= endIdx && !toolPairingBalancedBefore(session, nodes[startIdx]!)) {
      startIdx += 1
    }
    while (endIdx >= startIdx && !toolPairingBalancedAfter(session, nodes[endIdx]!)) {
      endIdx -= 1
    }
    if (endIdx < startIdx) continue
    const count = endIdx - startIdx + 1
    if (count < minMessages) continue
    let tokens = 0
    let nonNudgeCount = 0
    for (let pos = startIdx; pos <= endIdx; pos += 1) {
      const ev = eventAtOf(session, nodes[pos]!)
      const isNudge = ev !== undefined && isAcpNudgeEvent(ev)
      if (!isNudge) nonNudgeCount += 1
      if (minTokens === 0 || !isNudge) tokens += priced[pos]!.tokens
    }
    if (minTokens > 0 && nonNudgeCount === 0) continue
    if (tokens < minTokens) continue
    candidates.push({ start: nodes[startIdx]!, end: nodes[endIdx]!, tokens })
    if (strategy === 'first') {
      return { start: nodes[startIdx]!, end: nodes[endIdx]! }
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.tokens - a.tokens)
  return { start: candidates[0]!.start, end: candidates[0]!.end }
}

/** Compute the retained-tail boundary index for explicit folding/rollup. */
function retainedBoundaryIndex(session: Session, retainTurns = 1, retainTokens = 0): number | null {
  const priced = priceSurface(session)
  if (priced.length < 2) return null
  const nodes = session.surface.nodes
  if (nodes.length !== priced.length) return null
  const turns = surfaceTurns(session, nodes)
  const lastTurn = turns[turns.length - 1]!
  if (lastTurn === 0) return null
  const preferredTurns = Math.max(1, retainTurns)
  let keepFromIdx = 0
  if (retainTokens > 0) {
    let scanIdx = turns.length
    let total = 0
    while (scanIdx > 0) {
      const startIdx = turnStartIndex(turns, scanIdx - 1)
      let added = 0
      for (let index = startIdx; index < scanIdx; index += 1) added += priced[index]!.tokens
      if (total + added > retainTokens) break
      total += added
      scanIdx = startIdx
    }
    keepFromIdx = scanIdx
    if (scanIdx === turns.length) {
      let nodeTotal = 0
      keepFromIdx = turns.length
      const latestStart = turnStartIndex(turns, turns.length - 1)
      for (let index = turns.length - 1; index >= latestStart; index -= 1) {
        if (nodeTotal + priced[index]!.tokens > retainTokens) break
        nodeTotal += priced[index]!.tokens
        keepFromIdx = index
      }
    }
  } else {
    const mandatoryTurnFloor = Math.max(0, lastTurn - preferredTurns + 1)
    keepFromIdx = 0
    while (keepFromIdx < turns.length && turns[keepFromIdx]! < mandatoryTurnFloor) keepFromIdx += 1
  }
  while (keepFromIdx > 0 && keepFromIdx < nodes.length) {
    if (toolPairingBalancedBefore(session, nodes[keepFromIdx]!)) break
    keepFromIdx -= 1
  }
  return keepFromIdx >= nodes.length ? null : keepFromIdx
}

/** Count checkpoint carriers strictly before the retained tail (after optional system head). */
export function countFoldableCheckpoints(
  session: Session,
  retainTurns = 1,
  retainTokens = 0,
): number {
  const keepFromIdx = retainedBoundaryIndex(session, retainTurns, retainTokens)
  if (keepFromIdx === null) return 0
  const nodes = session.surface.nodes
  const startIdx = eventAtOf(session, nodes[0]!)?.type === 'system/message' ? 1 : 0
  let count = 0
  for (let index = startIdx; index < keepFromIdx; index += 1) {
    const event = eventAtOf(session, nodes[index]!)
    if (event !== undefined && isCheckpointNode(event)) count += 1
  }
  return count
}

/**
 * Select the oldest contiguous run of checkpoint carriers before the retained
 * tail for an explicit flat pointer-only rollup.
 */
export function selectCheckpointRollupRange(
  session: Session,
  retainTurns = 1,
  retainTokens = 0,
  minCount = 2,
  maxCount = MAX_ROLLUP_BATCH,
): SelectedCheckpointRollupRange | null {
  const keepFromIdx = retainedBoundaryIndex(session, retainTurns, retainTokens)
  if (keepFromIdx === null) return null
  const nodes = session.surface.nodes
  let firstIdx = eventAtOf(session, nodes[0]!)?.type === 'system/message' ? 1 : 0
  while (firstIdx < keepFromIdx) {
    const event = eventAtOf(session, nodes[firstIdx]!)
    if (event !== undefined && isCheckpointNode(event)) break
    firstIdx += 1
  }
  if (firstIdx >= keepFromIdx) return null
  const shadowedSeqs: number[] = []
  let idx = firstIdx
  while (idx < keepFromIdx && shadowedSeqs.length < maxCount) {
    const event = eventAtOf(session, nodes[idx]!)
    if (event === undefined || !isCheckpointNode(event)) break
    shadowedSeqs.push(nodes[idx]!)
    idx += 1
  }
  if (shadowedSeqs.length < minCount) return null
  return {
    start: shadowedSeqs[0]!,
    end: shadowedSeqs[shadowedSeqs.length - 1]!,
    shadowedSeqs,
  }
}

interface CompiledCandidate {
  readonly order: number
  readonly seq: number
  readonly line: string
  readonly priority: 0 | 1 | 2
}

function summarizeOmitted(omitted: readonly { seq: number }[]): string[] {
  if (omitted.length === 0) return []
  const sorted = [...omitted].sort((a, b) => a.seq - b.seq)
  const ranges: { start: number; end: number; count: number }[] = []
  for (const item of sorted) {
    const prev = ranges[ranges.length - 1]
    if (prev !== undefined && ranges.length > 0 && item.seq <= prev.end + 16) {
      prev.end = item.seq
      prev.count += 1
    } else {
      ranges.push({ start: item.seq, end: item.seq, count: 1 })
    }
  }
  if (ranges.length <= 3) {
    return ranges.map((r) => (
      r.start === r.end
        ? `... [omitted 1 message: seq ${r.start}; use decompress/search_context]`
        : `... [omitted ${r.count} messages: seq ${r.start}..${r.end}; use decompress/search_context]`
    ))
  }
  const total = sorted.length
  const first = sorted[0]!.seq
  const last = sorted[sorted.length - 1]!.seq
  return [`... [omitted ${total} messages: seq ${first}..${last}; use decompress/search_context]`]
}

function formatCheckpointPointer(seq: number, event: SessionEvent, meta?: CheckpointBlockMeta): string {
  if (meta !== undefined) {
    const range = meta.range !== undefined && meta.range !== '' ? ` · seq ${meta.range}` : ''
    return `(seq ${seq} block ${meta.kernelBlockId}) [tier ${meta.tier} · ${meta.topic} · ${meta.items} msgs ≈ ${meta.tokens} tok${range}]`
  }
  const compactionId = checkpointCompactionIdOf(event)
  const tag = compactionId === null ? 'legacy' : compactionId.slice(0, 8)
  return `(seq ${seq} block ${tag}) [existing checkpoint omitted; use decompress/search_context]`
}

function compactSnippet(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return single
  const head = Math.floor(maxLen * 0.65)
  const tail = Math.floor(maxLen * 0.3)
  return `${single.slice(0, head)} … ${single.slice(-tail)}`
}

/**
 * Render a compact, flat, high-signal seq-pointered index of a shadowed span.
 *
 * Plan 3 rules:
 * - Engine-written provenance header naming the real `topic` (never mislabeled
 *   as Model-written or hardcoded `manual /compact`).
 * - Existing checkpoint nodes render as a single-line pointer only — never
 *   inline nested templates.
 * - Budget prioritizes both ends, user messages, and the newest tail, and
 *   emits an explicit omitted notice for every dropped message.
 */
export function compileCheckpoint(
  session: Session,
  seqs: readonly number[],
  optionsOrMaxChars: number | CompileCheckpointOptions = DEFAULT_CHECKPOINT_MAX_CHARS,
): string {
  const options: CompileCheckpointOptions = typeof optionsOrMaxChars === 'number'
    ? { maxChars: optionsOrMaxChars }
    : optionsOrMaxChars
  const maxChars = options.maxChars ?? DEFAULT_CHECKPOINT_MAX_CHARS
  const topic = options.topic?.trim() || 'manual /compact'
  const blockTag = options.kernelBlockId ? ` (${options.kernelBlockId})` : ''
  const blockBySeq = options.blockBySeq

  const candidates: CompiledCandidate[] = []
  let order = 0
  for (const seq of seqs) {
    const event = eventAtOf(session, seq)
    if (event === undefined || event.type === 'system/message') continue
    if (isCheckpointNode(event)) {
      candidates.push({
        order,
        seq,
        line: formatCheckpointPointer(seq, event, blockBySeq?.get(seq)),
        priority: 0,
      })
      order += 1
      continue
    }
    // Historical ACP pressure nudges are transient telemetry, never conversation
    // history worth indexing inside a checkpoint.
    if (isAcpNudgeEvent(event)) continue
    const text = extractEventText(event).trim()
    // Host-injected session reminders are regenerated by the host; they are not
    // part of the consumed conversation and must not inflate the compiled view.
    if (text.startsWith('<system-reminder>')) continue
    const attachments = attachmentsOfEvent(event)
    const media = [
      ...(attachments.images > 0 ? [`[image ×${attachments.images}]`] : []),
      ...(attachments.files > 0 ? [`[file ×${attachments.files}]`] : []),
    ].join(' ')
    if (text.length === 0 && media.length === 0) continue
    const realUser = isRealUserMessage(event)
    const perLine = event.type === 'tool/result'
      ? 320
      : realUser
        ? 400
        : event.type === 'user/message'
          ? 280
          : 420
    const body = compactSnippet(text, perLine)
    const line = `(seq ${seq} ${roleOf(event)}) ${body}${media === '' ? '' : ` ${media}`}`
    candidates.push({
      order,
      seq,
      line,
      priority: realUser ? 0 : 2,
    })
    order += 1
  }

  // Always protect both ends (first and last meaningful entry in the span) and
  // favor the newer tail when filling remaining budget.
  const ranked: CompiledCandidate[] = candidates.map((entry, idx) => {
    if (idx === 0 || idx === candidates.length - 1 || entry.priority === 0) {
      return { ...entry, priority: 0 }
    }
    if (idx >= Math.max(0, candidates.length - 4)) {
      return { ...entry, priority: 1 }
    }
    return entry
  })

  const spanLabel = candidates.length > 0
    ? `seq ${candidates[0]!.seq}..${candidates[candidates.length - 1]!.seq}`
    : 'empty'
  const header = `[engine-written summary — ${topic}${blockTag}: deterministic index of ${candidates.length} message(s), ${spanLabel}; originals remain in the session log — use (seq N) with decompress or search_context to recover them, or compress this range for a semantic summary.]`
  const openTag = '<compiled-checkpoint>'
  const closeTag = '</compiled-checkpoint>'
  // Reserve headroom for omitted-range markers so output strictly respects maxChars.
  const reservedTail = closeTag.length + 1 + 160
  let used = header.length + 1 + openTag.length + 1 + reservedTail

  const picked = new Set<number>()
  const pickOrder: CompiledCandidate[] = []
  const tryPick = (entry: CompiledCandidate): boolean => {
    const cost = entry.line.length + 1
    if (used + cost > maxChars) return false
    picked.add(entry.order)
    pickOrder.push(entry)
    used += cost
    return true
  }

  // 1) P0: pointers, endpoints, and real user messages (newest first within P0
  //    so if even P0 overflows maxChars, the newest critical entries survive).
  const p0 = ranked.filter((c) => c.priority === 0).sort((a, b) => {
    const aIsEdge = a.order === 0 || a.order === ranked.length - 1
    const bIsEdge = b.order === 0 || b.order === ranked.length - 1
    if (aIsEdge !== bIsEdge) return aIsEdge ? -1 : 1
    return b.order - a.order
  })
  for (const entry of p0) tryPick(entry)

  // 2) P1: newest tail entries (newest first).
  const p1 = ranked.filter((c) => c.priority === 1).sort((a, b) => b.order - a.order)
  for (const entry of p1) tryPick(entry)

  // 3) P2: remaining earlier entries in chronological order.
  const p2 = ranked.filter((c) => c.priority === 2).sort((a, b) => a.order - b.order)
  for (const entry of p2) tryPick(entry)

  const renderPicked = (): string => {
    const lines: string[] = [header, openTag]
    let omittedRun: { seq: number }[] = []
    for (const entry of ranked) {
      if (picked.has(entry.order)) {
        if (omittedRun.length > 0) {
          lines.push(...summarizeOmitted(omittedRun))
          omittedRun = []
        }
        lines.push(entry.line)
      } else {
        omittedRun.push({ seq: entry.seq })
      }
    }
    if (omittedRun.length > 0) {
      lines.push(...summarizeOmitted(omittedRun))
    }
    lines.push(closeTag)
    return lines.join('\n')
  }

  // Hard cap enforcement: if exact omitted markers pushed the rendered text over
  // maxChars, evict the lowest-priority picked entries (reverse pick order).
  let rendered = renderPicked()
  while (rendered.length > maxChars && pickOrder.length > 0) {
    const dropped = pickOrder.pop()!
    picked.delete(dropped.order)
    rendered = renderPicked()
  }
  if (rendered.length > maxChars) {
    const fallbackNotice = `... [truncated to ${maxChars} chars; use decompress/search_context]\n${closeTag}`
    const prefix = `${header}\n${openTag}\n`
    if (prefix.length + fallbackNotice.length <= maxChars) {
      return `${prefix}${fallbackNotice}`
    }
    return rendered.slice(0, Math.max(0, maxChars))
  }
  return rendered
}

/** Per-child anchor budget in a rollup (≈200 tokens at 4 chars/token). */
export const ROLLUP_ANCHOR_CHARS = 800

/**
 * Compile a flat rollup index covering already-folded checkpoint blocks.
 * Child bodies are never inlined; each child keeps its compact pointer row, and
 * a child that carries a sticky anchor also contributes one bounded anchor line
 * (outcome / open items / exact values). The anchor is the minimum semantic
 * state that must remain visible after the child's summary leaves the surface.
 */
export function compileRollupCheckpoint(
  children: readonly RollupChildEntry[],
  options: CompileRollupOptions = {},
): string {
  const maxChars = options.maxChars ?? 12_000
  const topic = options.topic?.trim() || 'checkpoint rollup'
  const tier = options.tier ?? 2
  const blockTag = options.kernelBlockId ? ` (${options.kernelBlockId})` : ''
  const totalItems = children.reduce((sum, c) => sum + c.items, 0)
  const totalTokens = children.reduce((sum, c) => sum + c.tokens, 0)
  const header = `[engine-written summary — ${topic}${blockTag}: tier-${tier} rollup of ${children.length} checkpoint block(s), ${totalItems} original message(s) ≈ ${totalTokens} tok; originals remain in the session log — use decompress or search_context with bN or (seq N) to recover them.]`
  const lines: string[] = [header, '<compiled-checkpoint>']
  // Reserve the WORST-CASE omission footers (both can appear together) before
  // filling the body, so footers can never push the compiled checkpoint over
  // maxChars. The anchor footer names every omitted child, not just a count.
  const summarySeqs = children.map((child) => child.summarySeq)
  const seqSpan = summarySeqs.length === 0
    ? ''
    : `${Math.min(...summarySeqs)}..${Math.max(...summarySeqs)}`
  const childIdList = children.map((child) => child.kernelBlockId).join(', ')
  const footerReserve =
    `... [omitted ${children.length} rolled-up block line(s): seq ${seqSpan}; use decompress/search_context]`.length + 1
    + `... [omitted ${children.length} anchor line(s) for ${childIdList}; decompress the child block for its summary]`.length + 1
  let used = header.length + 1 + '<compiled-checkpoint>'.length + 1 + '</compiled-checkpoint>'.length + 1 + footerReserve
  let omitted = 0
  let omittedFirst: number | null = null
  let omittedLast: number | null = null
  let omittedAnchors = 0
  const omittedAnchorIds: string[] = []
  for (const child of children) {
    const cleanTopic = child.topic.replace(/\s+/g, ' ').trim() || 'checkpoint'
    const line = `- ${child.kernelBlockId} (seq ${child.summarySeq}) | tier ${child.tier} | ${cleanTopic} | ${child.items} msgs ≈ ${child.tokens} tok | range ${child.range}`
    if (used + line.length + 1 > maxChars) {
      omitted += 1
      omittedFirst = omittedFirst ?? child.summarySeq
      omittedLast = child.summarySeq
      continue
    }
    lines.push(line)
    used += line.length + 1
    const anchor = child.anchor === undefined ? undefined : normalizeRollupAnchor(child.anchor)
    if (anchor === undefined) continue
    const anchorLine = `  anchor: ${anchor}`
    if (used + anchorLine.length + 1 > maxChars) {
      omittedAnchors += 1
      omittedAnchorIds.push(child.kernelBlockId)
      continue
    }
    lines.push(anchorLine)
    used += anchorLine.length + 1
  }
  if (omitted > 0 && omittedFirst !== null && omittedLast !== null) {
    lines.push(`... [omitted ${omitted} rolled-up block line(s): seq ${omittedFirst}..${omittedLast}; use decompress/search_context]`)
  }
  if (omittedAnchors > 0) {
    lines.push(`... [omitted ${omittedAnchors} anchor line(s) for ${omittedAnchorIds.join(', ')}; decompress the child block for its summary]`)
  }
  lines.push('</compiled-checkpoint>')
  return lines.join('\n')
}

function normalizeRollupAnchor(anchor: string): string | undefined {
  const flat = anchor.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length <= ROLLUP_ANCHOR_CHARS ? flat : `${flat.slice(0, ROLLUP_ANCHOR_CHARS - 1).trimEnd()}…`
}

function roleOf(event: SessionEvent): string {
  switch (event.type) {
    case 'user/message': return 'user'
    case 'assistant/message': return 'assistant'
    case 'tool/result': return 'tool'
    case 'developer/message': return 'developer'
    default: return event.type
  }
}
