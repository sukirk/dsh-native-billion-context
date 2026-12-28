import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSessionHeader,
  checkSessionLog,
  buildForkSeed,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { buildForkCreation } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { newArraySessionData } from './session-data.ts'

const image = {
  type: 'image' as const,
  attachment: { attachmentId: 'att-fork-1', mediaType: 'image/png' as const, bytes: 68, width: 1, height: 1, name: 'pixel.png' },
} as unknown as ContentBlock

function ev<T extends string>(type: T, seq: number, data: unknown, extra: Record<string, unknown> = {}): SessionEvent {
  return { type, seq, time: seq, data, ...extra } as unknown as SessionEvent
}

test('fork seed carries a compressed checkpoint, its image block, and accepts a new message', () => {
  const header = buildSessionHeader('session-fork-source' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = [
    ev('user/message', 0, { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'look at this' }, image] }, { surfaceOp: 'append' }),
    ev('assistant/message', 1, {
      turn: 1,
      step: 1,
      message: { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'seen' }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      stream: [],
    }, { surfaceOp: 'append' }),
    ev('compaction/start', 2, { compactionId: 'c1', turn: 1 }),
    ev('compaction/summary', 3, {
      compactionId: 'c1',
      summary: [{ type: 'text', text: '<compacted-summary>\nsummary of the image span\n</compacted-summary>' }, image],
      shadowedRange: { start: 0, end: 0 },
      shadowedSeqs: [0],
      shadowedTokenCount: 10,
      provider: 'test',
      model: 'test',
    }),
    ev('user/message', 4, {
      role: 'user',
      id: 'u2',
      content: [{ type: 'text', text: '<compacted-summary>\nsummary of the image span\n</compacted-summary>' }, image],
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
    }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] }),
    ev('compaction/end', 5, { compactionId: 'c1', turn: 1 }),
    ev('user/message', 6, { role: 'user', id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue after the fold' }] }, { surfaceOp: 'append' }),
  ]
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const sourceData = newArraySessionData(log)
  const source = Session.fromData(sourceData, { mode: 'create' })
  assert.equal(source.deriveMessages().filter((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'image')).length, 1)

  const seed = buildForkSeed(log.events, 6 as never)
  assert.ok(seed.some((e) => e.type === 'user/message' && JSON.stringify(e.data).includes('att-fork-1')))
  assert.ok(seed.some((e) => e.type === 'session/end-seed'))

  const created = buildForkCreation(sourceData, 'session-fork-child' as never, { at: 6 as never })
  const childLog = checkSessionLog(created.header.id, created.header, created.options.seed, created.options.inheritedEventCount, 'snapshot')
  const child = Session.fromData(newArraySessionData(childLog), { mode: 'create' })
  const images = child.deriveMessages().filter((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'image'))
  assert.equal(images.length, 1)
  child.append('user/message', { role: 'user', id: 'u4' as never, source: { kind: 'user' }, content: [{ type: 'text', text: 'continue the conversation' }] }, { surfaceOp: 'append' })
  assert.ok(child.deriveMessages().some((m) => JSON.stringify(m.content).includes('continue the conversation')))
})
