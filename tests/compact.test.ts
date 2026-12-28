import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AcpCompactionEngine from '../src/index.ts'
import { newArraySessionData } from './session-data.ts'

test('/compact folds a real session and the session can continue afterwards', async () => {
  const header = buildSessionHeader('session-compact-test' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let i = 0; i < 12; i += 1) {
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i} ${'x'.repeat(1200)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1, step: i + 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'y'.repeat(1200)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })
  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 20_000 })
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent

  const result = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(result !== null)
  const first = result.summary?.[0]
  const marker = first?.type === 'text' ? first.text : ''
  assert.match(marker, /manual \/compact/)
  const before = session.deriveMessages().length
  session.append('user/message', { role: 'user', id: 'after-compact' as never, source: { kind: 'user' }, content: [{ type: 'text', text: 'continue after compact' }] }, { surfaceOp: 'append' })
  const after = session.deriveMessages()
  assert.ok(after.length >= before)
  assert.ok(after.some((message) => JSON.stringify(message.content).includes('continue after compact')))
})

test('/compact compiles a checkpoint when the kernel protects a short image-bearing history', async () => {
  const header = buildSessionHeader('session-compact-image' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  const image = {
    type: 'image' as const,
    attachment: { attachmentId: 'att-compact-image', mediaType: 'image/png' as const, bytes: 69, width: 1, height: 1, name: 'image.png' },
  }
  push('user/message', { role: 'user', id: 'img', source: { kind: 'user' }, content: [{ type: 'text', text: 'remember this image' }, image] }, { surfaceOp: 'append' })
  for (let i = 0; i < 4; i += 1) {
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `short turn ${i}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: i + 2, step: 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: 'OK' }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })
  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 20_000 })
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent
  const result = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(result !== null)
  assert.ok((result.summary ?? []).some((block) => block.type === 'image'))
  assert.match(JSON.stringify(result.summary), /manual \/compact/)
})
