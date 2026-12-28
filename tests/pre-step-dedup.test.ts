import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AcpCompactionEngine from '../src/index.ts'
import { newArraySessionData } from './session-data.ts'

function makeHighPressureSession(id: string): Session {
  const header = buildSessionHeader(id as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  // Exceed both 45% pressure AND the kernel's 5,000-token min-benefit floor so buildNudge fires.
  for (let i = 0; i < 12; i += 1) {
    push(
      'user/message',
      { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i} ${'alpha beta gamma '.repeat(350)}` }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn: i + 1,
        step: 1,
        message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'delta epsilon zeta '.repeat(350)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
        usage: { inputTokens: 1500, outputTokens: 200, totalTokens: 1700 },
        stream: [],
      },
      { surfaceOp: 'append' },
    )
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  return Session.fromData(newArraySessionData(log), { mode: 'create' })
}

function countNudges(messages: readonly unknown[]): number {
  return messages.filter((msg) => {
    const src = (msg as { source?: { kind?: string } } | null)?.source
    return src?.kind === 'plugin:acp-nudge'
  }).length
}

test('host engine yields on agent/pre-step when preset mounts its own AcpCompactionEngine', async () => {
  const root = new Context()
  const hostCtx = root.isolate('compaction')
  const presetCtx = root.isolate('compaction')
  const hostEngine = new AcpCompactionEngine(hostCtx, { modelContextLimit: 20_000, autoFold: false })
  const presetEngine = new AcpCompactionEngine(presetCtx, { modelContextLimit: 20_000, autoFold: false })
  assert.notEqual(hostEngine, presetEngine)

  // Mirror DSH's agentPresets.serviceFor(agent, 'compaction') returning the preset's isolated engine.
  root.provide('agentPresets', {
    serviceFor: (_agent: unknown, name: string) => (name === 'compaction' ? presetEngine : undefined),
  })

  const session = makeHighPressureSession('session-pre-step-dedup-dual')
  const agent = {
    id: 'agent-dual',
    session,
    options: { provider: 'test', model: 'test' },
    ctx: {
      get: (name: string) => (name === 'tokenMeter' ? { measure: () => ({ surfaceTokens: 17_000 }) } : undefined),
    },
  } as unknown as Agent

  const decision = await root.waterfall(
    'agent/pre-step' as never,
    { agent, messages: [], turn: 7, step: 1, signal: new AbortController().signal } as never,
    () => Promise.resolve({ kind: 'enter', messages: [] }) as never,
  ) as { kind: string; messages: unknown[] }

  assert.equal(decision.kind, 'enter')
  assert.equal(countNudges(decision.messages), 1, 'expected exactly one acp-nudge across host + preset engines')
})

test('host engine yields when preset compaction is a cross-module AcpCompactionEngine brand', async () => {
  const root = new Context()
  new AcpCompactionEngine(root.isolate('compaction'), { modelContextLimit: 20_000, autoFold: false })

  const otherModuleEngine = { [Symbol.for('dsh-native-billion-context.engineId')]: 'other-module-instance' }
  root.provide('agentPresets', {
    serviceFor: (_agent: unknown, name: string) => (name === 'compaction' ? otherModuleEngine : undefined),
  })

  const session = makeHighPressureSession('session-pre-step-dedup-brand')
  const agent = {
    id: 'agent-brand',
    session,
    options: { provider: 'test', model: 'test' },
    ctx: {
      get: (name: string) => (name === 'tokenMeter' ? { measure: () => ({ surfaceTokens: 17_000 }) } : undefined),
    },
  } as unknown as Agent

  const decision = await root.waterfall(
    'agent/pre-step' as never,
    { agent, messages: [], turn: 7, step: 1, signal: new AbortController().signal } as never,
    () => Promise.resolve({ kind: 'enter', messages: [] }) as never,
  ) as { kind: string; messages: unknown[] }

  assert.equal(decision.kind, 'enter')
  assert.equal(countNudges(decision.messages), 0, 'host engine must yield to another branded engine instance')
})

test('host engine stays active when preset mounts a non-ACP compaction backend', async () => {
  const root = new Context()
  new AcpCompactionEngine(root.isolate('compaction'), { modelContextLimit: 20_000, autoFold: false })

  // Clean Web profile: preset keeps compaction-basic (no ACP engine brand).
  root.provide('agentPresets', {
    serviceFor: (_agent: unknown, name: string) => (name === 'compaction' ? { kind: 'compaction-basic' } : undefined),
  })

  const session = makeHighPressureSession('session-pre-step-dedup-foreign')
  const agent = {
    id: 'agent-foreign',
    session,
    options: { provider: 'test', model: 'test' },
    ctx: {
      get: (name: string) => (name === 'tokenMeter' ? { measure: () => ({ surfaceTokens: 17_000 }) } : undefined),
    },
  } as unknown as Agent

  const decision = await root.waterfall(
    'agent/pre-step' as never,
    { agent, messages: [], turn: 7, step: 1, signal: new AbortController().signal } as never,
    () => Promise.resolve({ kind: 'enter', messages: [] }) as never,
  ) as { kind: string; messages: unknown[] }

  assert.equal(decision.kind, 'enter')
  assert.equal(countNudges(decision.messages), 1, 'host engine must keep nudging when preset uses compaction-basic')
})

test('host engine yields on agent/request-error when preset owns another AcpCompactionEngine', async () => {
  const root = new Context()
  const hostEngine = new AcpCompactionEngine(root.isolate('compaction'), { modelContextLimit: 10_000, autoFold: false })
  const presetEngine = new AcpCompactionEngine(root.isolate('compaction'), { modelContextLimit: 10_000, autoFold: false })

  // Spy on foldLargest for both instances.
  let hostFolds = 0
  let presetFolds = 0
  const hostAny = hostEngine as unknown as { foldLargest: () => Promise<null> }
  const presetAny = presetEngine as unknown as { foldLargest: () => Promise<null> }
  hostAny.foldLargest = async () => { hostFolds += 1; return null }
  presetAny.foldLargest = async () => { presetFolds += 1; return null }

  root.provide('agentPresets', {
    serviceFor: (_agent: unknown, name: string) => (name === 'compaction' ? presetEngine : undefined),
  })

  const session = makeHighPressureSession('session-overflow-dedup')
  const agent = {
    id: 'agent-overflow',
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
  } as unknown as Agent

  await root.waterfall(
    'agent/request-error' as never,
    {
      agent,
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'too long' },
      signal: new AbortController().signal,
    } as never,
    () => Promise.resolve(undefined) as never,
  )

  assert.equal(hostFolds, 0, 'yielding host engine must not run overflow recovery')
  assert.equal(presetFolds, 1, 'active preset engine must run overflow recovery once')
})

test('single engine wrapped in a Cordis Service Proxy stays active on agent/pre-step', async () => {
  const root = new Context()
  const engine = new AcpCompactionEngine(root.isolate('compaction'), { modelContextLimit: 20_000, autoFold: false })
  const proxied = new Proxy(engine, {})

  const session = makeHighPressureSession('session-pre-step-proxy-self')
  const agent = {
    id: 'agent-proxy-self',
    session,
    options: { provider: 'test', model: 'test' },
    ctx: {
      get: (name: string) => {
        if (name === 'compaction') return proxied
        if (name === 'tokenMeter') return { measure: () => ({ surfaceTokens: 17_000 }) }
        return undefined
      },
    },
  } as unknown as Agent

  const decision = await root.waterfall(
    'agent/pre-step' as never,
    { agent, messages: [], turn: 7, step: 1, signal: new AbortController().signal } as never,
    () => Promise.resolve({ kind: 'enter', messages: [] }) as never,
  ) as { kind: string; messages: unknown[] }

  assert.equal(decision.kind, 'enter')
  assert.equal(countNudges(decision.messages), 1, 'proxied self must never yield to itself')
})
