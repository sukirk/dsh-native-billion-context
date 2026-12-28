import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, buildForkSeed, type SessionEvent } from '@deepseek-ai/dsh-session'
import { buildForkCreation } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import AcpCompactionEngine from '../src/index.ts'
import { newArraySessionData } from './session-data.ts'

const image = {
  type: 'image' as const,
  attachment: { attachmentId: 'att-compact-fork', mediaType: 'image/png' as const, bytes: 68, width: 1, height: 1, name: 'pixel.png' },
} as unknown as ContentBlock

test('/compact keeps an image in the checkpoint and a fork of that session can continue', async () => {
  const header = buildSessionHeader('session-compact-fork' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let i = 0; i < 16; i += 1) {
    const content: unknown[] = i === 0
      ? [{ type: 'text', text: 'look at this image' }, image]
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
  const source = Session.fromData(data, { mode: 'create' })
  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 20_000 })
  const agent = {
    session: source,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent

  const result = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(result !== null)
  const summaryHasImage = result.summary?.some((block) => block.type === 'image')
  assert.equal(summaryHasImage, true)

  const boundary = (events.length - 1) as never
  const seed = buildForkSeed(log.events, boundary)
  assert.ok(seed.some((event) => JSON.stringify(event.data).includes('att-compact-fork')))
  const created = buildForkCreation(data, 'session-compact-fork-child' as never, { at: boundary })
  const childLog = checkSessionLog(created.header.id, created.header, created.options.seed, created.options.inheritedEventCount, 'snapshot')
  const child = Session.fromData(newArraySessionData(childLog), { mode: 'create' })
  const images = child.deriveMessages().filter((message) => Array.isArray(message.content) && message.content.some((block) => block.type === 'image'))
  assert.equal(images.length, 1)
  child.append('user/message', { role: 'user', id: 'after-compact-fork' as never, source: { kind: 'user' }, content: [{ type: 'text', text: 'continue after compact fork' }] }, { surfaceOp: 'append' })
  assert.ok(child.deriveMessages().some((message) => JSON.stringify(message.content).includes('continue after compact fork')))
})
