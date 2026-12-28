import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AcpCompactionEngine from '../src/index.ts'
import { NUDGE_MAX_PER_TURN, NUDGE_MIN_STEP_GAP } from '../src/nudge.ts'
import { newArraySessionData } from './session-data.ts'

function makeHighPressureSession(id: string): Session {
  const header = buildSessionHeader(id as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let i = 0; i < 12; i += 1) {
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i} ${'alpha beta gamma '.repeat(350)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: i + 1,
      step: 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'delta epsilon zeta '.repeat(350)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1500, outputTokens: 200, totalTokens: 1700 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  return Session.fromData(newArraySessionData(log), { mode: 'create' })
}

function nudgesOf(messages: readonly unknown[]): Array<{ source?: Record<string, unknown> }> {
  return messages.filter((msg) => (msg as { source?: { kind?: string } })?.source?.kind === 'plugin:acp-nudge') as never
}

test('unified nudge budget caps total per turn and enforces step gap', async () => {
  const root = new Context()
  new AcpCompactionEngine(root.isolate('compaction'), { modelContextLimit: 10_000, autoFold: false })
  const session = makeHighPressureSession('session-nudge-budget')
  const agent = {
    id: 'agent-budget',
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: (name: string) => (name === 'tokenMeter' ? { measure: () => ({ surfaceTokens: 17_000 }) } : undefined) },
  } as unknown as Agent
  const counts: number[] = []
  let firstSource: Record<string, unknown> | undefined
  for (const step of [1, 2, 3, 4, 5, 6]) {
    const decision = await root.waterfall(
      'agent/pre-step' as never,
      { agent, messages: [], turn: 7, step, signal: new AbortController().signal } as never,
      () => Promise.resolve({ kind: 'enter', messages: [] }) as never,
    ) as { messages: unknown[] }
    const hit = nudgesOf(decision.messages)
    counts.push(hit.length)
    if (step === 1) firstSource = hit[0]?.source
  }
  assert.deepEqual(counts, [1, 0, 1, 0, 1, 0], `gap=${NUDGE_MIN_STEP_GAP}, cap=${NUDGE_MAX_PER_TURN}`)
  assert.equal(firstSource?.engine, 'dsh-native-billion-context')
  assert.equal(firstSource?.turn, 7)
  assert.equal(firstSource?.step, 1)
  assert.equal(firstSource?.mode, 'emergency')
  assert.deepEqual(firstSource?.activeBlocks, [])
})
