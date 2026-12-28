import test from 'node:test'
import assert from 'node:assert/strict'
import { createCore } from 'acp-kernel'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { makeTools } from '../src/tools.ts'
import { AcpStateStore } from '../src/state.ts'
import { blockRegistry } from '../src/region.ts'
import { selectRangeRows, rangeTableTitle } from '../src/nudge.ts'
import { sessionEventsOf } from '../src/session-events.ts'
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
  const hide = new Set<string>()
  const tools = makeTools({ kernel, store, modelContextLimit: 50_000, compressCallIdsToHide: hide })
  const compress = tools.find((tool) => tool.name === 'compress')!
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent
  return { compress, agent, store, hide }
}

test('compress preview without content is read-only and reports status, blocks and ranges', async () => {
  const session = makeSession('preview-status')
  const { compress, agent, store, hide } = compressHarness(session)
  await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'First consumed span summary with enough detail.', facts: 'fact-one' }],
  } as never, { agent, callId: 'call-real-1' } as never)

  const eventsBefore = sessionEventsOf(session).length
  const stateBefore = JSON.stringify(store.stateFor(session))
  const blocksBefore = blockRegistry(session).length
  const hideBefore = [...hide]

  const preview = await compress.execute({ preview: true } as never, { agent, callId: 'call-preview-status' } as never) as { text: string }

  assert.match(preview.text, /\[preview\] compress status — read-only/)
  assert.match(preview.text, /CONTEXT BREAKDOWN/)
  assert.match(preview.text, /Context pressure: ~\d+ tokens of 50000 window/)
  assert.match(preview.text, /Nudge: (ACTIVE|idle) — /)
  assert.match(preview.text, /b1 → seq \d+/)
  assert.match(preview.text, /Compressible ranges \(\d+, oldest first; exact surface seqs/)
  assert.match(preview.text, /Surface: \d+ nodes, seqs \d+\.\.\d+/)
  assert.match(preview.text, /no block was written, no events appended, no nudge state advanced/)

  assert.equal(sessionEventsOf(session).length, eventsBefore, 'preview must not append session events')
  assert.equal(JSON.stringify(store.stateFor(session)), stateBefore, 'preview must not persist kernel state')
  assert.equal(blockRegistry(session).length, blocksBefore, 'preview must not create a block')
  assert.deepEqual([...hide], hideBefore, 'preview must not schedule a compress-pair prune')
})

test('compress preview with content dry-runs validation and estimates savings without writing', async () => {
  const session = makeSession('preview-dry-run')
  const { compress, agent, store, hide } = compressHarness(session)
  const eventsBefore = sessionEventsOf(session).length
  const stateBefore = JSON.stringify(store.stateFor(session))

  const preview = await compress.execute({
    preview: true,
    content: [{ startSeq: 0, endSeq: 5, summary: 'Dry-run span summary with enough detail for the estimated block.', facts: 'fact-dry' }],
  } as never, { agent, callId: 'call-preview-dry' } as never) as { text: string }

  assert.match(preview.text, /\[preview\] compress dry run — read-only; nothing was written/)
  assert.match(preview.text, /Would compress 1 block\(s\), ~\d+ tokens reclaimed/)
  assert.match(preview.text, /host-meter estimate: \d+ shadowed − \d+ summary/)
  assert.match(preview.text, /would create block: seqs \d+\.\.\d+, \d+ messages shadowed, tier 1/)
  assert.match(preview.text, /Checkpoint seqs: none \(no live active blocks\)\./)
  assert.match(preview.text, /Compressible ranges \(/)
  assert.match(preview.text, /Preview only — nothing was written/)

  assert.equal(sessionEventsOf(session).length, eventsBefore, 'dry run must not append session events')
  assert.equal(JSON.stringify(store.stateFor(session)), stateBefore, 'dry run must not persist kernel state')
  assert.equal(blockRegistry(session).length, 0, 'dry run must not create a block')
  assert.equal(hide.size, 0, 'dry run must not schedule a compress-pair prune')

  // The same content still lands for real after the dry run.
  const real = await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'Dry-run span summary with enough detail for the estimated block.', facts: 'fact-dry' }],
  } as never, { agent, callId: 'call-real-after-preview' } as never) as { text: string }
  assert.match(real.text, /Compressed 1 block\(s\)/)
  assert.match(real.text, /Surface: \d+ nodes/)
  assert.match(real.text, /Compressible ranges \(/)
  assert.ok(blockRegistry(session).length > 0)
})

test('compress preview reports rejected ranges and wraps the preview flag', async () => {
  const session = makeSession('preview-rejected')
  const { compress, agent } = compressHarness(session)
  await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'First consumed span summary with enough detail.', facts: 'fact-one' }],
  } as never, { agent, callId: 'call-real-1' } as never)
  const eventsBefore = sessionEventsOf(session).length

  const wrapped = await compress.execute({
    arguments: JSON.stringify({ preview: true }),
  } as never, { agent, callId: 'call-preview-wrapped' } as never) as { text: string }
  assert.match(wrapped.text, /\[preview\] compress status — read-only/)

  // A top-level preview flag may arrive beside wrapped content; unwrap the
  // content instead of treating the call as a no-content status request.
  const mixed = await compress.execute({
    preview: true,
    arguments: JSON.stringify({
      content: [{ startSeq: 6, endSeq: 11, summary: 'Wrapped dry-run content with enough summary text.', facts: 'fact-mixed' }],
    }),
  } as never, { agent, callId: 'call-preview-mixed' } as never) as { text: string }
  assert.match(mixed.text, /\[preview\] compress dry run/)
  assert.match(mixed.text, /Would compress 1 block\(s\)/)

  const retry = await compress.execute({
    preview: true,
    content: [{ startSeq: 0, endSeq: 5, summary: 'Retry of an already folded span with enough detail.', facts: 'fact-retry' }],
  } as never, { agent, callId: 'call-preview-rejected' } as never) as { text: string }
  assert.match(retry.text, /Would compress 0 block\(s\) — no ranges accepted\./)
  assert.match(retry.text, /already compressed/)
  assert.match(retry.text, /b1 → seq \d+/)
  assert.match(retry.text, /Surface: \d+ nodes/)
  assert.equal(sessionEventsOf(session).length, eventsBefore, 'rejected preview must not write events')
})

test('real compress failure and missing-content paths end with fresh state and ranges', async () => {
  const session = makeSession('compress-error-tail')
  const { compress, agent } = compressHarness(session)
  const missing = await compress.execute({} as never, { agent, callId: 'call-missing' } as never) as { text: string }
  assert.match(missing.text, /compress: missing content/)
  assert.match(missing.text, /compress\(\{ preview: true \}\)/)
  assert.match(missing.text, /Surface: \d+ nodes, seqs \d+\.\.\d+/)
  assert.match(missing.text, /Compressible ranges \(/)

  await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'First consumed span summary with enough detail.', facts: 'fact-one' }],
  } as never, { agent, callId: 'call-real-1' } as never)
  const retry = await compress.execute({
    content: [{ startSeq: 0, endSeq: 5, summary: 'Already folded span retry with enough detail.', facts: 'fact-retry' }],
  } as never, { agent, callId: 'call-retry' } as never) as { text: string }
  assert.match(retry.text, /Compressed 0 block\(s\)/)
  assert.match(retry.text, /already compressed/)
  assert.match(retry.text, /b1 → seq \d+/)
  assert.match(retry.text, /Surface: \d+ nodes/)
  assert.match(retry.text, /Compressible ranges \(/)
})

test('range-table selection keeps the largest reclaimable spans and oldest-first display', () => {
  const ranges = [1, 2, 3, 4, 5, 6, 7].map((start, index) => ({
    start,
    end: start + 1,
    count: 2,
    tokens: index === 6 ? 9000 : 100 - index,
    toolPct: 0,
    images: 0,
    files: 0,
  }))
  const selected = selectRangeRows(ranges, 6)
  assert.equal(selected.length, 6)
  assert.ok(selected.some((range) => range.start === 7), 'the largest range must not be crowded out')
  assert.deepEqual(selected.map((range) => range.start), [...selected.map((range) => range.start)].sort((a, b) => a - b))
  assert.equal(rangeTableTitle(ranges.length, selected.length), 'Compressible ranges (6 of 7, oldest first; exact surface seqs — usable as-is):')
})
