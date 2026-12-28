import test from 'node:test'
import assert from 'node:assert/strict'
import { createCore } from 'acp-kernel'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { makeTools } from '../src/tools.ts'
import { buildNudgeText } from '../src/nudge.ts'
import { AcpStateStore } from '../src/state.ts'
import { blockRegistry, hostPriceSummary, rebuildBlockLedger, summarySeqOfKernelBlock } from '../src/region.ts'
import { MAX_ANCHOR_CHARS, joinBlockAnchors } from '../src/block-ledger.ts'
import { compileRollupCheckpoint } from '../src/selection.ts'
import { sessionEventsOf } from '../src/session-events.ts'
import { estimateHostMessage } from '../src/host-tokens.ts'
import { withSummaryFramePrefix } from '../src/messages.ts'
import { newArraySessionData } from './session-data.ts'

function makeSession(id: string, pairs = 12): Session {
  const header = buildSessionHeader(id as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  push('turn/start', { turn: 1 })
  for (let i = 0; i < pairs; i += 1) {
    push('user/message', { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i} ${'alpha beta gamma '.repeat(300)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1,
      step: i + 1,
      message: { role: 'assistant', id: `a${i}`, content: [{ type: 'text', text: `answer ${i} ${'delta epsilon zeta '.repeat(300)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  return Session.fromData(newArraySessionData(log), { mode: 'create' })
}

function compressHarness(session: Session) {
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
  return { compress, agent }
}

test('multi-parent anchors share the cap so every parent keeps a visible slice', () => {
  const joined = joinBlockAnchors([
    { label: 'b1', anchor: 'A'.repeat(900) },
    { label: 'b2', anchor: 'B'.repeat(900) },
  ])
  assert.ok(joined !== undefined)
  assert.ok(joined.length <= MAX_ANCHOR_CHARS, `length ${joined.length}`)
  assert.match(joined, /^b1: A+… \| b2: B+…$/)
})

test('tier-2 distillation inherits both parents’ long anchors without dropping the second', async () => {
  const session = makeSession('session-anchor-multi-parent')
  const { compress, agent } = compressHarness(session)
  const anchor1 = `Q2 K-1351 ${'A'.repeat(900)}`
  const anchor2 = `open Q6-Q8 ${'B'.repeat(900)}`
  await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'Consumed lookup state one with enough summary text.', facts: 'Q2 K-1351', anchor: anchor1 }],
  } as never, { agent, callId: 'call-multi-1' } as never)
  await compress.execute({
    content: [{ startSeq: 6, endSeq: 11, summary: 'Consumed lookup state two with enough summary text.', facts: 'Q6-Q8 open', anchor: anchor2 }],
  } as never, { agent, callId: 'call-multi-2' } as never)
  const out = await compress.execute({
    content: [{ startSeq: 'b1', endSeq: 'b2', summary: 'Distilled two-parent state with enough summary text.', facts: 'Q2 K-1351; Q6-Q8 open' }],
  } as never, { agent, callId: 'call-multi-3' } as never) as { text: string }
  assert.match(out.text, /Compressed 1 block\(s\).*tier 2/s)
  const ledger = rebuildBlockLedger(sessionEventsOf(session))
  const inherited = ledger[ledger.length - 1]!.anchor ?? ''
  assert.match(inherited, /b1: Q2 K-1351/)
  assert.match(inherited, /b2: open Q6-Q8/)
  assert.ok(inherited.length <= MAX_ANCHOR_CHARS, `anchor length ${inherited.length}`)
})

test('a block-boundary span over mixed active tiers is rejected instead of stranding a carrier', async () => {
  const session = makeSession('session-mixed-tier')
  const { compress, agent } = compressHarness(session)
  await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'First active tier-1 block with enough summary text.', facts: 'one' }],
  } as never, { agent, callId: 'call-mix-1' } as never)
  await compress.execute({
    content: [{ startSeq: 6, endSeq: 11, summary: 'Second active tier-1 block with enough summary text.', facts: 'two' }],
  } as never, { agent, callId: 'call-mix-2' } as never)
  await compress.execute({
    content: [{ startSeq: 'b2', endSeq: 'b2', summary: 'Distilled tier-2 block with enough summary text.', facts: 'two' }],
  } as never, { agent, callId: 'call-mix-3' } as never)
  const before = blockRegistry(session)
  assert.equal(before.find((entry) => entry.kernelBlockId === 'b1')?.active, true)
  assert.equal(before.find((entry) => entry.kernelBlockId === 'b3')?.active, true)
  assert.equal(before.find((entry) => entry.kernelBlockId === 'b3')?.tier, 2)

  const out = await compress.execute({
    content: [{ startSeq: 'b1', endSeq: 'b3', summary: 'Attempted mixed-tier span with enough summary text.', facts: 'none' }],
  } as never, { agent, callId: 'call-mix-4' } as never) as { text: string }
  assert.match(out.text, /Compressed 0 block\(s\)/)
  assert.match(out.text, /rejected — a block-boundary distill consumes only tier-1/)
  assert.match(out.text, /b3, tier 2/)

  const after = blockRegistry(session)
  for (const id of ['b1', 'b3']) {
    const entry = after.find((item) => item.kernelBlockId === id)!
    assert.equal(entry.active, true)
    assert.ok(entry.summarySeq !== null && session.surface.nodes.includes(entry.summarySeq as never), `${id} carrier must remain on surface`)
  }
})

test('rollup footer stays under maxChars and names omitted anchor children', () => {
  const children = Array.from({ length: 8 }, (_, i) => ({
    kernelBlockId: `b${i + 1}`,
    summarySeq: 100 + i,
    tier: 1 as const,
    topic: `child topic ${i + 1}`,
    items: 12,
    tokens: 4000,
    range: `${i * 20 + 1}..${i * 20 + 20}`,
    anchor: `child ${i + 1} ${'anchor detail '.repeat(70)}`,
  }))
  const maxChars = 4200
  const text = compileRollupCheckpoint(children, {
    kernelBlockId: 'b9',
    tier: 2,
    topic: 'budgeted rollup',
    maxChars,
  })
  assert.ok(text.length <= maxChars, `expected <= ${maxChars}, got ${text.length}`)
  assert.match(text, /omitted \d+ anchor line\(s\) for b\d+/)
  const omitted = /omitted \d+ anchor line\(s\) for ([^;]+);/.exec(text)
  assert.ok(omitted !== null, text)
  assert.match(omitted[1]!, /b\d+/)
})

test('hostPriceSummary prices the framed checkpoint exactly and above bare text', () => {
  const blocks = [{ type: 'text' as const, text: 'compiled checkpoint body' }]
  assert.equal(hostPriceSummary(blocks), estimateHostMessage({
    content: [{ type: 'text', text: withSummaryFramePrefix('compiled checkpoint body') }],
  }))
  assert.ok(hostPriceSummary(blocks) > estimateHostMessage({ content: blocks }))
})

test('nudge guide checks surface liveness before naming an active bN target', async () => {
  const session = makeSession('session-stale-guide', 8)
  const { compress, agent } = compressHarness(session)
  await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'Active block whose carrier will disappear with enough summary text.', facts: 'one' }],
  } as never, { agent, callId: 'call-guide-1' } as never)
  const entry = blockRegistry(session).find((item) => item.kernelBlockId === 'b1')!
  assert.ok(entry.summarySeq !== null)
  assert.equal(summarySeqOfKernelBlock(session, 'b1'), entry.summarySeq)
  // Simulate a legacy mixed-tier fold that left b1 active without its carrier.
  const nodes = session.surface.nodes as unknown as number[]
  const index = nodes.indexOf(entry.summarySeq as never)
  assert.ok(index >= 0)
  nodes.splice(index, 1)
  assert.equal(summarySeqOfKernelBlock(session, 'b1'), null)
  const guide = buildNudgeText({
    shouldInject: true,
    reason: 'test',
    compressibleRanges: [],
    activeBlockSpans: [],
    contextUsage: 0.9,
    tier: null,
    breakdown: { emergencyOverride: 0, overLimit: 0 },
  } as never, false, session, { ranges: [], refs: { byRef: {} } })
  assert.doesNotMatch(guide, /Distillable active blocks/)
  assert.doesNotMatch(guide, /b1 \(tier 1/)
})
