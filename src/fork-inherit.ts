/**
 * Early-boundary fork inheritance.
 *
 * A DSH fork seed is a prefix of the parent event log. A fork cut AFTER a
 * compaction therefore replays the checkpoint, but a cut BEFORE it replays the
 * raw prefix — even when the parent had already folded the same messages. This
 * module materializes the safe parent blocks into the seeded child before its
 * first model request.
 *
 * Only two kinds of block are eligible:
 *  - the block's whole shadowed span is inside the inherited prefix, and
 *  - the summary was compiled from that span alone (`summaryScope:'range-only'`).
 *
 * A model-written summary may have read the surrounding conversation, so it is
 * never injected across an earlier boundary. A failed materialization leaves the
 * child on its ordinary raw-prefix view; it never breaks the fork.
 *
 * @module dsh-native-billion-context/fork-inherit
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { mediaBlocksOfSeqs } from './messages.ts'
import {
  rebuildBlockLedger,
  readCompactionSummary,
  runCompactionTransaction,
  type AcpBlockLedgerEntry,
} from './region.ts'

interface ForkContext {
  readonly parentId: string
}

interface Logger {
  info?(message: string): void
  warn?(message: string): void
  debug?(message: string): void
}

const forkContext = new AsyncLocalStorage<ForkContext>()
const wrappedControllers = new WeakSet<object>()

/** Identity selected for the child's parent, and how it was found. */
export interface ForkParent {
  readonly id: string
  readonly source: 'lineage' | 'header' | 'prefix'
}

/** Outcome of one early-boundary materialization pass. */
export interface ForkInheritanceResult {
  readonly parent: ForkParent | null
  readonly materialized: number
  readonly considered: number
  readonly skipped: string
}

function eventAt(events: readonly SessionEvent[], seq: number): SessionEvent | undefined {
  return events[seq]
}

function sameEvent(a: SessionEvent, b: SessionEvent): boolean {
  if (a === b) return true
  if (a.seq !== b.seq || a.type !== b.type || a.time !== b.time) return false
  // The seed normally shares the frozen event objects. A cold parent may hand
  // out equal copies, so fall back to the full JSON only when identity failed.
  return JSON.stringify(a) === JSON.stringify(b)
}

function findParentByPrefix(ctx: Context, child: Session): ForkParent | null {
  const count = Number(child.inheritedEventCount)
  if (!Number.isSafeInteger(count) || count <= 0) return null
  const childEvents = child.snapshotEvents(0 as never, count as never)
  if (childEvents.length !== count) return null
  const sessions = ctx.get('sessions') as { list?: () => Session[] } | undefined
  const list = sessions?.list?.() ?? []
  for (const candidate of list) {
    if (candidate.id === child.id) continue
    if (candidate.snapshotEvents(0 as never, count as never).length !== count) continue
    const parentEvents = candidate.snapshotEvents(0 as never, count as never)
    let match = true
    for (let index = 0; index < count; index += 1) {
      const left = parentEvents[index]
      const right = childEvents[index]
      if (left === undefined || right === undefined || !sameEvent(left, right)) {
        match = false
        break
      }
    }
    if (match) return { id: candidate.id, source: 'prefix' }
  }
  return null
}

function resolveParent(ctx: Context, child: Session): ForkParent | null {
  const fromLineage = forkContext.getStore()?.parentId
  if (typeof fromLineage === 'string' && fromLineage.length > 0) {
    return { id: fromLineage, source: 'lineage' }
  }
  const fromHeader = child.header.parentSession
  if (typeof fromHeader === 'string' && fromHeader.length > 0) {
    return { id: fromHeader, source: 'header' }
  }
  return findParentByPrefix(ctx, child)
}

function childWindowForBlock(
  child: Session,
  block: AcpBlockLedgerEntry,
): { start: number; end: number } | null {
  if (block.shadowedSeqs.length === 0) return null
  const wanted = new Set<number>(block.shadowedSeqs)
  const nodes = child.surface.nodes
  const indices: number[] = []
  for (const seq of block.shadowedSeqs) {
    const index = nodes.indexOf(seq as never)
    if (index < 0) return null
    indices.push(index)
  }
  const startIdx = Math.min(...indices)
  const endIdx = Math.max(...indices)
  if (endIdx - startIdx + 1 !== block.shadowedSeqs.length) return null
  for (let index = startIdx; index <= endIdx; index += 1) {
    const seq = nodes[index]
    if (seq === undefined || !wanted.has(seq)) return null
  }
  return { start: nodes[startIdx]!, end: nodes[endIdx]! }
}

function summaryBlocksOf(parentEvents: readonly SessionEvent[], block: AcpBlockLedgerEntry): ContentBlock[] | null {
  if (block.summarySeq === undefined) return null
  const event = parentEvents.find((candidate) => {
    if (candidate.type !== 'compaction/summary') return false
    return (candidate.data as { compactionId?: unknown }).compactionId === block.blockId
  })
  if (event === undefined) return null
  const raw = readCompactionSummary(event).summary
  if (!Array.isArray(raw) || raw.length === 0) return null
  const summary = raw as ContentBlock[]
  const hasText = summary.some((part) => part.type === 'text' && part.text.trim().length > 0)
  return hasText ? [...summary] : null
}

function alreadyVisible(childLedger: readonly AcpBlockLedgerEntry[], block: AcpBlockLedgerEntry): boolean {
  return childLedger.some((candidate) => {
    if (candidate.blockId === block.blockId) return true
    if (block.kernelBlockId !== undefined && candidate.kernelBlockId === block.kernelBlockId) return true
    if (candidate.shadowedSeqs.length !== block.shadowedSeqs.length) return false
    return candidate.shadowedSeqs.every((seq, index) => seq === block.shadowedSeqs[index])
  })
}

/**
 * Materialize every safe parent block into a seeded child. Never throws.
 * @param ctx - plugin context.
 * @param child - freshly created fork child.
 * @param parent - resolved parent identity.
 * @param logger - plugin logger.
 * @returns count and skip reason.
 */
export async function materializeInheritedBlocks(
  ctx: Context,
  child: Session,
  parent: ForkParent,
  logger: Logger,
): Promise<ForkInheritanceResult> {
  if (child.header.isSeeded !== true) {
    return { parent, materialized: 0, considered: 0, skipped: 'not-seeded' }
  }
  const boundary = Number(child.inheritedEventCount) - 1
  if (!Number.isSafeInteger(boundary) || boundary < 0) {
    return { parent, materialized: 0, considered: 0, skipped: 'no-boundary' }
  }
  let parentEvents: readonly SessionEvent[] | undefined
  const sessions = ctx.get('sessions') as { get?: (id: string) => Session | undefined } | undefined
  const liveParent = sessions?.get?.(parent.id)
  if (liveParent !== undefined) {
    parentEvents = liveParent.snapshotEvents()
  } else {
    const query = ctx.get('sessionQuery') as {
      observeSession?: (id: string) => Promise<{ events: readonly SessionEvent[]; dispose?: () => void }>
    } | undefined
    if (query?.observeSession !== undefined) {
      try {
        const observation = await query.observeSession(parent.id)
        parentEvents = observation.events
        observation.dispose?.()
      } catch (error) {
        logger.warn?.(`fork-inherit: parent "${parent.id}" cannot be observed: ${String(error)}`)
      }
    }
  }
  if (parentEvents === undefined) {
    return { parent, materialized: 0, considered: 0, skipped: 'parent-unavailable' }
  }

  const parentLedger = rebuildBlockLedger(parentEvents)
  const childEvents = child.snapshotEvents()
  const childLedger = rebuildBlockLedger(childEvents)
  const superseded = new Set(parentLedger.flatMap((entry) => entry.parentBlockIds))
  let considered = 0
  let materialized = 0
  for (const block of parentLedger) {
    if (block.summaryScope !== 'range-only') continue
    if (block.shadowedSeqs.length === 0) continue
    if (!block.shadowedSeqs.every((seq) => seq <= boundary)) continue
    if (block.summarySeq === undefined) continue
    if (superseded.has(block.blockId)) continue
    considered += 1
    if (alreadyVisible(childLedger, block)) continue
    const window = childWindowForBlock(child, block)
    if (window === null) continue
    const summary = summaryBlocksOf(parentEvents, block)
    if (summary === null) continue
    const media = mediaBlocksOfSeqs(child, block.shadowedSeqs)
    const mediaKeys = new Set(summary.flatMap((part) => {
      if (part.type !== 'image' && part.type !== 'file') return []
      const id = typeof part.attachment?.attachmentId === 'string' ? part.attachment.attachmentId : ''
      return [`${part.type}:${id}`]
    }))
    const extraMedia = media.filter((part) => {
      if (part.type !== 'image' && part.type !== 'file') return false
      const id = typeof part.attachment?.attachmentId === 'string' ? part.attachment.attachmentId : ''
      return !mediaKeys.has(`${part.type}:${id}`)
    })
    try {
      runCompactionTransaction(child, {
        start: window.start as never,
        end: window.end as never,
        shadowedSeqs: block.shadowedSeqs,
        summary: [...summary, ...extraMedia],
        shadowedTokenCount: block.shadowedTokenCount,
        provider: 'fork-inherit',
        model: 'compiled-parent-checkpoint',
        ...(block.topic === undefined ? {} : { topic: block.topic }),
        tier: block.tier,
        ...(block.kernelBlockId === undefined ? {} : { kernelBlockId: block.kernelBlockId }),
        ...(block.parentBlockIds.length === 0 ? {} : { parentBlockIds: block.parentBlockIds }),
        ...(block.directMessageIds === undefined ? {} : { directMessageIds: block.directMessageIds }),
        ...(block.effectiveMessageIds === undefined ? {} : { effectiveMessageIds: block.effectiveMessageIds }),
        ...(block.anchor === undefined ? {} : { anchor: block.anchor }),
        ...(block.origin === undefined ? {} : { origin: block.origin }),
        ...(block.trigger === undefined ? {} : { trigger: block.trigger }),
        ...(block.taskRefs === undefined ? {} : { taskRefs: block.taskRefs }),
        summaryScope: 'range-only',
      })
      materialized += 1
    } catch (error) {
      logger.warn?.(`fork-inherit: block ${block.blockId} skipped: ${String(error)}`)
    }
  }
  if (materialized > 0) {
    logger.info?.(`fork-inherit: materialized ${materialized}/${considered} parent checkpoint(s) at boundary ${boundary}`)
  }
  return {
    parent,
    materialized,
    considered,
    skipped: materialized === 0 ? 'no-safe-block' : '',
  }
}

function installControllerLineage(ctx: Context, logger: Logger): void {
  const install = (): void => {
    const controller = ctx.get('sessionController') as {
      fork?: (request: { sessionId: string }) => Promise<unknown>
    } | undefined
    if (controller === undefined || typeof controller.fork !== 'function') return
    if (wrappedControllers.has(controller)) return
    try {
      const original = controller.fork
      controller.fork = function (request: { sessionId: string }): Promise<unknown> {
        return forkContext.run({ parentId: request.sessionId }, () => original.call(this, request))
      }
      wrappedControllers.add(controller)
    } catch (error) {
      logger.warn?.(`fork-inherit: cannot hook sessionController.fork: ${String(error)}`)
    }
  }
  install()
  ctx.on('internal/service', (name: unknown) => {
    if (name === 'sessionController') install()
  })
}

/**
 * Register early-boundary fork materialization.
 * @param ctx - plugin context.
 * @param logger - plugin logger.
 */
export function installForkInheritance(ctx: Context, logger: Logger): void {
  installControllerLineage(ctx, logger)
  ctx.on('session/created', (child: Session) => {
    if (child.header.isSeeded !== true) return
    // `session/created` is a synchronous announcement; appends are rejected
    // until every listener returns. A microtask still runs before the first
    // user message task and after the announcement is complete.
    queueMicrotask(() => {
      const parent = resolveParent(ctx, child)
      if (parent === null) return
      materializeInheritedBlocks(ctx, child, parent, logger).catch((error) => {
        logger.warn?.(`fork-inherit: deferred materialization failed: ${String(error)}`)
      })
    })
  })
}
