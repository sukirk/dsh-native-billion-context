import test from 'node:test'
import assert from 'node:assert/strict'
import { createCore } from 'acp-kernel'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { makeTools } from '../src/tools.ts'
import { buildNudgeText } from '../src/nudge.ts'
import { AcpStateStore } from '../src/state.ts'
import { rebuildBlockLedger } from '../src/region.ts'
import { decodeAcpBlockLedger, deriveBlockAnchor, encodeAcpBlockLedger } from '../src/block-ledger.ts'
import { compileRollupCheckpoint } from '../src/selection.ts'
import { sessionEventsOf } from '../src/session-events.ts'
import { newArraySessionData } from './session-data.ts'

function makeSession(id: string): Session {
  const header = buildSessionHeader(id as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  push('turn/start', { turn: 1 })
  for (let i = 0; i < 12; i += 1) {
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i} ${'alpha beta gamma '.repeat(400)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1,
      step: i + 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'delta epsilon zeta '.repeat(400)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  return Session.fromData(newArraySessionData(log), { mode: 'create' })
}

test('block ledger round-trips sticky anchor and provenance fields', () => {
  const blocks = encodeAcpBlockLedger({
    tier: 1,
    kernelBlockId: 'b7',
    anchor: 'Q2 K-1351 done; open Q6-Q8',
    origin: 'model',
    trigger: 'explicit',
    taskRefs: ['task-1'],
  })
  const decoded = decodeAcpBlockLedger(blocks)
  assert.equal(decoded.anchor, 'Q2 K-1351 done; open Q6-Q8')
  assert.equal(decoded.origin, 'model')
  assert.equal(decoded.trigger, 'explicit')
  assert.deepEqual(decoded.taskRefs, ['task-1'])
})

test('derived anchor uses functional FACTS and never invents one for engine pointers', () => {
  assert.equal(deriveBlockAnchor('Summary body.\n\nFACTS:\nQ2 K-1351\nopen Q6-Q8'), 'Q2 K-1351 | open Q6-Q8')
  assert.equal(deriveBlockAnchor('[engine-written summary — automatic pressure fold (b1): pointer index]'), undefined)
  assert.equal(deriveBlockAnchor('Summary body.\n\nFACTS:\nnone'), undefined)
})

test('rollup inlines child anchors and bounds them under the pointer rows', () => {
  const text = compileRollupCheckpoint([
    { kernelBlockId: 'b1', summarySeq: 4, tier: 1, topic: 'lookup', items: 3, tokens: 4000, range: '1..10', anchor: 'Q2 K-1351; open Q6-Q8' },
    { kernelBlockId: 'b2', summarySeq: 8, tier: 1, topic: 'answer', items: 2, tokens: 2000, range: '11..16', anchor: 'Q1-Q10 delivered' },
  ], { kernelBlockId: 'b3', tier: 2, topic: 'checkpoint rollup' })
  assert.match(text, /- b1 \(seq 4\)/)
  assert.match(text, /^  anchor: Q2 K-1351; open Q6-Q8$/m)
  assert.match(text, /^  anchor: Q1-Q10 delivered$/m)
  assert.ok(text.indexOf('anchor: Q2') > text.indexOf('- b1 (seq 4)'))
})

test('model compress persists the anchor and reports host-meter savings matching the ledger', async () => {
  const session = makeSession('session-anchor-meter')
  const kernel = createCore()
  const store = new AcpStateStore()
  const tools = makeTools({ kernel, store, modelContextLimit: 50_000, compressCallIdsToHide: new Set() })
  const compress = tools.find((tool) => tool.name === 'compress')!
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent
  const out = await compress.execute({
    content: [{
      startSeq: 0,
      endSeq: 5,
      summary: 'Three consumed turns about the ledger lookup.',
      facts: 'Q2 K-1351; Q6-Q8 still open',
      anchor: 'Q2 K-1351 confirmed; Q6-Q8 open; next check seq 42',
    }],
  } as never, { agent, callId: 'call-anchor-1' } as never) as { text: string }
  const match = /Compressed 1 block\(s\), ~(\d+) tokens reclaimed \(host-meter basis: (\d+) shadowed − (\d+) summary\)/.exec(out.text)
  assert.ok(match !== null, out.text)
  const shadowedReported = Number(match[2])
  const summaryReported = Number(match[3])
  assert.ok(shadowedReported > summaryReported, out.text)
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0]!.shadowedTokenCount, shadowedReported)
  assert.equal(ledger[0]!.origin, 'model')
  assert.equal(ledger[0]!.trigger, 'explicit')
  assert.equal(ledger[0]!.anchor, 'Q2 K-1351 confirmed; Q6-Q8 open; next check seq 42')

  // Failed re-compression of the old raw span: P2 fallback must point at the
  // active bN instead of leaving the model with a bare "already compressed".
  const retry = await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'retry old raw span with more than fifty characters of summary text.', facts: 'none' }],
  } as never, { agent, callId: 'call-anchor-retry' } as never) as { text: string }
  assert.match(retry.text, /Compressed 0 block\(s\)/)
  assert.match(retry.text, /active block\(s\) b1 /)
  assert.match(retry.text, /startSeq\/endSeq: "b1"/)

  // A tier-2 distillation that omits its own anchor inherits the parent's
  // anchor, so deeper rollups cannot silently drop precision.
  const distill = await compress.execute({
    content: [{ startSeq: 'b1', endSeq: 'b1', summary: 'Distilled tier-2 summary of the same consumed lookup state.', facts: 'Q2 K-1351' }],
  } as never, { agent, callId: 'call-anchor-distill' } as never) as { text: string }
  assert.match(distill.text, /Compressed 1 block\(s\).*tier 2/s)
  const after = rebuildBlockLedger(sessionEventsOf(session))
  assert.equal(after.length, 2)
  assert.equal(after[1]!.tier, 2)
  assert.match(after[1]!.anchor ?? '', /^b1: Q2 K-1351 confirmed; Q6-Q8 open/)

  // With no live raw range, the nudge names only current active bN targets and
  // never leaks a kernel m ref or the folded raw span.
  const guide = buildNudgeText({
    shouldInject: true,
    reason: 'test',
    compressibleRanges: [],
    activeBlockSpans: [],
    contextUsage: 0.9,
    tier: null,
    breakdown: { emergencyOverride: 0, overLimit: 0 },
  } as never, false, session, { ranges: [], refs: { byRef: {} } })
  assert.match(guide, /Distillable active blocks/)
  assert.match(guide, /b2 \(tier 2, covers seq [0-9]+\.\.5\)/)
  assert.doesNotMatch(guide, /\bm\d+\b/)
})
