import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { buildForkCreation } from '@deepseek-ai/dsh-session-data'
import type { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import AcpCompactionEngine from '../src/index.ts'
import { materializeInheritedBlocks } from '../src/fork-inherit.ts'
import { rebuildBlockLedger } from '../src/region.ts'
import { newArraySessionData } from './session-data.ts'

const image = {
  type: 'image' as const,
  attachment: { attachmentId: 'att-early-fork', mediaType: 'image/png' as const, bytes: 68, width: 1, height: 1, name: 'pixel.png' },
} as unknown as ContentBlock

function sourceSession(): { session: Session; data: ArraySessionData; events: SessionEvent[] } {
  const header = buildSessionHeader('session-early-source' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let i = 0; i < 14; i += 1) {
    const content: unknown[] = i === 0
      ? [{ type: 'text', text: 'remember this image' }, image]
      : [{ type: 'text', text: `question ${i} ${'x'.repeat(1200)}` }]
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1, step: i + 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'y'.repeat(1200)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const data = newArraySessionData(log)
  return { session: Session.fromData(data, { mode: 'create' }), data, events }
}

function fakeContext(source: Session): Context {
  return {
    get: (name: string) => name === 'sessions' ? { get: () => source, list: () => [source] } : undefined,
  } as unknown as Context
}

test('early-boundary fork materializes a range-only parent checkpoint and keeps its image', async () => {
  const { session: source, data, events } = sourceSession()
  const engine = new AcpCompactionEngine(new (await import('@deepseek-ai/cordis')).Context(), { modelContextLimit: 20_000 })
  const agent = {
    session: source,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent
  const result = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(result !== null)
  const parentLedger = rebuildBlockLedger(source.snapshotEvents())
  assert.equal(parentLedger.length, 1)
  assert.equal(parentLedger[0]?.summaryScope, 'range-only')

  // Cut BEFORE the compaction transaction: the native seed only has the raw
  // prefix, so the child cannot see the parent checkpoint without materializing.
  const boundary = (result.startSeq - 1) as never
  const created = buildForkCreation(data, 'session-early-child' as never, { at: boundary })
  const childLog = checkSessionLog(created.header.id, created.header, created.options.seed, created.options.inheritedEventCount, 'snapshot')
  const child = Session.fromData(newArraySessionData(childLog), { mode: 'create' })
  assert.equal(rebuildBlockLedger(child.snapshotEvents()).length, 0)

  const outcome = await materializeInheritedBlocks(
    fakeContext(source),
    child,
    { id: source.id as never, source: 'lineage' },
    { info: () => undefined, warn: () => undefined },
  )
  assert.equal(outcome.materialized, 1)
  const childLedger = rebuildBlockLedger(child.snapshotEvents())
  assert.equal(childLedger.length, 1)
  const derived = child.deriveMessages()
  assert.ok(derived.some((message) => JSON.stringify(message.content).includes('<compacted-summary>')))
  assert.ok(derived.some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === 'image')))
  child.append('user/message', { role: 'user', id: 'early-after' as never, source: { kind: 'user' }, content: [{ type: 'text', text: 'continue after early fork' }] }, { surfaceOp: 'append' })
  assert.ok(child.deriveMessages().some((message) => JSON.stringify(message.content).includes('continue after early fork')))
  assert.ok(events.length > 0)
})

test('a conversation-scoped summary is never materialized across an earlier boundary', async () => {
  const header = buildSessionHeader('session-early-source-2' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let i = 0; i < 8; i += 1) {
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i} ${'x'.repeat(1200)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1, step: i + 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'y'.repeat(1200)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const beforeCompaction = seq
  push('compaction/start', { compactionId: 'c-conv', turn: 1 })
  push('compaction/summary', {
    compactionId: 'c-conv',
    summary: [{ type: 'text', text: '<compacted-summary>\nconversation summary\n</compacted-summary>' }],
    shadowedRange: { start: 0, end: 3 },
    shadowedSeqs: [0, 1, 2, 3],
    shadowedTokenCount: 100,
    provider: 'test',
    model: 'test',
    rawOutput: [{ type: 'text', text: JSON.stringify({ $dshAcpBlockLedger: 1, tier: 1, kernelBlockId: 'b1', directMessageIds: ['m00001', 'm00002', 'm00003', 'm00004'], summaryScope: 'conversation' }) }],
  })
  push('user/message', { role: 'user', id: 'c-conv-node', source: { kind: 'compact-checkpoint', compactionId: 'c-conv' }, content: [{ type: 'text', text: '<compacted-summary>\nconversation summary\n</compacted-summary>' }] }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 }, sourceEventSeqs: [0, 1, 2, 3] })
  push('compaction/end', { compactionId: 'c-conv', turn: 1 })
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const data = newArraySessionData(log)
  const source = Session.fromData(data, { mode: 'create' })
  const created = buildForkCreation(data, 'session-early-child-2' as never, { at: (beforeCompaction - 1) as never })
  const childLog = checkSessionLog(created.header.id, created.header, created.options.seed, created.options.inheritedEventCount, 'snapshot')
  const child = Session.fromData(newArraySessionData(childLog), { mode: 'create' })
  const outcome = await materializeInheritedBlocks(
    fakeContext(source),
    child,
    { id: source.id as never, source: 'lineage' },
    { info: () => undefined, warn: () => undefined },
  )
  assert.equal(outcome.materialized, 0)
  assert.equal(rebuildBlockLedger(child.snapshotEvents()).length, 0)
})

test('early-boundary materialization keeps multiple image and file references, deduped', async () => {
  const header = buildSessionHeader('session-early-media' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  const images = ['att-a', 'att-b', 'att-c'].map((id) => ({
    type: 'image' as const,
    attachment: { attachmentId: id, mediaType: 'image/png' as const, bytes: 68, width: 1, height: 1, name: `${id}.png` },
  }))
  const files = ['att-file-a', 'att-file-b'].map((id) => ({
    type: 'file' as const,
    attachment: { attachmentId: id, mediaType: 'text/plain' as const, bytes: 12, name: `${id}.txt` },
  }))
  const content: unknown[] = [
    { type: 'text', text: 'remember these images and files' },
    images[0], images[1], images[2], files[0], files[1],
    // Duplicate reference must not create a second block.
    images[0],
  ]
  push('user/message', { role: 'user', id: 'media-0', source: { kind: 'user' }, content }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', id: 'media-a0', content: [{ type: 'text', text: 'seen' }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    stream: [],
  }, { surfaceOp: 'append' })
  for (let i = 0; i < 12; i += 1) {
    push('user/message', { role: 'user', id: `media-u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `turn ${i} ${'x'.repeat(1200)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1, step: i + 2,
      message: { role: 'assistant', id: `media-a${i}`, content: [{ type: 'text', text: `answer ${i} ${'y'.repeat(1200)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const data = newArraySessionData(log)
  const source = Session.fromData(data, { mode: 'create' })
  const engine = new AcpCompactionEngine(new (await import('@deepseek-ai/cordis')).Context(), { modelContextLimit: 20_000 })
  const agent = {
    session: source,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent
  const result = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(result !== null)
  const boundary = (result.startSeq - 1) as never
  const created = buildForkCreation(data, 'session-early-media-child' as never, { at: boundary })
  const childLog = checkSessionLog(created.header.id, created.header, created.options.seed, created.options.inheritedEventCount, 'snapshot')
  const child = Session.fromData(newArraySessionData(childLog), { mode: 'create' })
  const outcome = await materializeInheritedBlocks(fakeContext(source), child, { id: source.id as never, source: 'lineage' }, { info: () => undefined, warn: () => undefined })
  assert.equal(outcome.materialized, 1)
  const blocks = child.deriveMessages().flatMap((message) => Array.isArray(message.content) ? message.content : [])
  const imageIds = new Set(blocks.filter((block) => block.type === 'image').map((block) => (block as { attachment: { attachmentId: string } }).attachment.attachmentId))
  const fileIds = new Set(blocks.filter((block) => block.type === 'file').map((block) => (block as { attachment: { attachmentId: string } }).attachment.attachmentId))
  assert.deepEqual([...imageIds].sort(), ['att-a', 'att-b', 'att-c'])
  assert.deepEqual([...fileIds].sort(), ['att-file-a', 'att-file-b'])
})
