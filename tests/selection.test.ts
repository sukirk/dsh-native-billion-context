import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'

import { Session } from '@deepseek-ai/dsh-session-store'
import AcpCompactionEngine from '../src/index.ts'
import { SUMMARY_FRAME_PREFIX, withSummaryFramePrefix, kernelBlockIdByCompactionId, projectEvent } from '../src/messages.ts'
import { blockRegistry, expandShadowedSeqs, liveCheckpointCarriersInSpan } from '../src/region.ts'
import { eventAtOf, sessionEventsOf } from '../src/session-events.ts'
import {
  compileCheckpoint,
  compileRollupCheckpoint,
  countFoldableCheckpoints,
  DEFAULT_CHECKPOINT_MAX_CHARS,
  isAcpNudgeEvent,
  MIN_AUTOFOLD_MESSAGES,
  MIN_AUTOFOLD_TOKENS,
  selectCheckpointRollupRange,
  selectCompactableRange,
} from '../src/selection.ts'
import { newArraySessionData } from './session-data.ts'

function makeSession(): Session {
  const header = buildSessionHeader('session-selection-test' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let turn = 1; turn <= 5; turn += 1) {
    push('turn/start', { turn })
    push('user/message', { role: 'user', id: `u${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${turn} ${'x'.repeat(2000)}` }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn, step: 1,
      message: { role: 'assistant', id: `a${turn}`, content: [{ type: 'text', text: `answer ${turn} ${'y'.repeat(2000)}` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
    }, { surfaceOp: 'append' })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  return Session.fromData(newArraySessionData(log), { mode: 'create' })
}

test('selection folds a head-anchored span and retains the latest turn', () => {
  const session = makeSession()
  const range = selectCompactableRange(session, 1, 0)
  assert.ok(range !== null)
  const shadowed = session.surface.nodes.filter((seq) => seq >= range.start && seq <= range.end)
  assert.equal(shadowed[0], session.surface.nodes[0])
  assert.ok(!shadowed.includes(session.surface.nodes.at(-1)!))
  assert.ok(!shadowed.includes(session.surface.nodes.at(-2)!))
})

test('compiled checkpoint keeps seq pointers and original snippets', () => {
  const session = makeSession()
  const text = compileCheckpoint(session, session.surface.nodes.slice(0, 4))
  assert.match(text, /\(seq \d+ user\)/)
  assert.match(text, /\(seq \d+ assistant\)/)
  assert.match(text, /decompress|search_context/)
  assert.match(text, /^\[engine-written summary — manual \/compact:/)
  const framed = withSummaryFramePrefix(text)
  assert.ok(!framed.includes(SUMMARY_FRAME_PREFIX))
})

test('compiled checkpoint uses real topic, preserves user request and endpoints, and marks omissions explicitly', () => {
  const header = buildSessionHeader('session-selection-budget' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  push('turn/start', { turn: 1 })
  push('user/message', { role: 'user', id: 'u0', source: { kind: 'user' }, content: [{ type: 'text', text: 'initial request ALPHA' }] }, { surfaceOp: 'append' })
  for (let i = 1; i <= 14; i += 1) {
    push('assistant/message', {
      turn: 1, step: i,
      message: {
        role: 'assistant',
        id: `a${i}`,
        content: [{ type: 'text', text: i === 10 ? `FATAL ERROR: boom-${i} ${'z'.repeat(200)}` : `noise-${i} ${'n'.repeat(400)}` }],
        source: { kind: 'model', provider: 'test', model: 'test' },
      },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  push('assistant/message', {
    turn: 1, step: 15,
    message: { role: 'assistant', id: 'a-last', content: [{ type: 'text', text: 'final decision OMEGA' }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })

  const text = compileCheckpoint(session, session.surface.nodes, {
    maxChars: 1400,
    topic: 'automatic pressure fold',
    kernelBlockId: 'b7',
  })
  assert.match(text, /^\[engine-written summary — automatic pressure fold \(b7\):/)
  assert.ok(!text.includes('manual /compact'))
  assert.match(text, /initial request ALPHA/)
  assert.ok(!text.includes('FATAL ERROR: boom-10'), 'content keywords must not drive checkpoint retention')
  assert.match(text, /final decision OMEGA/)
  assert.match(text, /\.\.\. \[omitted \d+ message/)
  assert.ok(!withSummaryFramePrefix(text).includes(SUMMARY_FRAME_PREFIX))
})

test('flat immutable blocks: /compact skips existing checkpoints, registers kernelBlockId, and rollup preserves all originals', async () => {
  const session = makeSession()
  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 20_000 })
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent

  // First /compact folds turns 1..4 into b1.
  const first = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(first !== null)
  const firstText = first.summary?.[0]?.type === 'text' ? first.summary[0].text : ''
  assert.match(firstText, /^\[engine-written summary — manual \/compact \(b1\):/)
  assert.ok(!firstText.includes(SUMMARY_FRAME_PREFIX))

  // Calling /compact again without new raw history must NOT re-nest b1!
  const second = await engine.compactNow(agent, new AbortController().signal)
  assert.equal(second, null)

  // Verify ledger alignment: kernelBlockId, summaryOfBlockId, liveCheckpointCarriersInSpan.
  const reg1 = blockRegistry(session)
  assert.equal(reg1.length, 1)
  assert.equal(reg1[0]!.kernelBlockId, 'b1')
  assert.equal(reg1[0]!.tier, 1)
  const carriers = liveCheckpointCarriersInSpan(session, session.surface.nodes)
  assert.equal(carriers.length, 1)
  assert.equal(carriers[0]!.kernelBlockId, 'b1')

  const cpEvent = eventAtOf(session, reg1[0]!.summarySeq!)!
  const kMap = kernelBlockIdByCompactionId(sessionEventsOf(session))
  const projected = projectEvent(cpEvent, undefined, kMap)
  assert.equal(projected[0]?.summaryOfBlockId, 'b1')

  // Append two more turns and fold again: should create a SECOND flat b2 block,
  // never swallowing b1.
  const beforeSecondRaw = [...first.shadowedSeqs]
  for (const turn of [6, 7]) {
    session.append('turn/start', { turn })
    session.append('user/message', { role: 'user', id: `u${turn}` as never, source: { kind: 'user' }, content: [{ type: 'text', text: `turn ${turn} prompt` }] }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn, step: 1,
      message: { role: 'assistant', id: `a${turn}` as never, content: [{ type: 'text', text: `turn ${turn} reply` }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const nextRange = selectCompactableRange(session, 1, 0)
  assert.ok(nextRange !== null)
  // The checkpoint carrier occupies surface slot 0 (with its replacement user/message
  // seq > the older turn-5 raw seqs), so selectCompactableRange MUST start strictly
  // after slot 0 and leave the checkpoint carrier untouched.
  assert.ok(session.surface.nodes.indexOf(nextRange.start as never) > 0)
  assert.ok(nextRange.start !== reg1[0]!.summarySeq)
  const secondFold = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(secondFold !== null)
  const secondText = secondFold.summary?.[0]?.type === 'text' ? secondFold.summary[0].text : ''
  assert.match(secondText, /\(b2\)/)
  assert.ok(!secondText.includes(SUMMARY_FRAME_PREFIX))
  assert.ok(!secondText.includes('[engine-written summary — manual /compact (b1)'))
  assert.equal(countFoldableCheckpoints(session, 1, 0), 2)

  // Rollup range selects b1 and b2 cleanly; compileRollupCheckpoint produces a flat tier-2 pointer block.
  const rollupRange = selectCheckpointRollupRange(session, 1, 0, 2)
  assert.ok(rollupRange !== null)
  assert.equal(rollupRange.shadowedSeqs.length, 2)
  const rollupText = compileRollupCheckpoint([
    { kernelBlockId: 'b1', summarySeq: rollupRange.shadowedSeqs[0]!, tier: 1, topic: 'manual /compact', items: 8, tokens: 1200, range: '1..20' },
    { kernelBlockId: 'b2', summarySeq: rollupRange.shadowedSeqs[1]!, tier: 1, topic: 'manual /compact', items: 4, tokens: 600, range: '21..30' },
  ], { kernelBlockId: 'b3', tier: 2, topic: 'checkpoint rollup' })
  assert.match(rollupText, /^\[engine-written summary — checkpoint rollup \(b3\): tier-2 rollup of 2 checkpoint block\(s\)/)
  assert.match(rollupText, /- b1 \(seq \d+\) \| tier 1 \| manual \/compact \| 8 msgs ≈ 1200 tok \| range 1\.\.20/)
  assert.ok(!withSummaryFramePrefix(rollupText).includes(SUMMARY_FRAME_PREFIX))

  // Overflow recovery triggers flat rollup when only checkpoints remain before the retained tail.
  const rolled = await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
  assert.ok(rolled !== null)
  const regAfter = blockRegistry(session)
  const b3 = regAfter.find((entry) => entry.kernelBlockId === 'b3')
  assert.ok(b3 !== undefined)
  assert.equal(b3.tier, 2)
  assert.equal(b3.parentBlockIds.length, 2)
  assert.equal(regAfter.filter((entry) => entry.active).length, 1)
  const expanded = expandShadowedSeqs(session, b3.blockId)
  for (const seq of beforeSecondRaw) {
    assert.ok(expanded.includes(seq), `expected original seq ${seq} to stay recoverable after rollup`)
  }
})

test('selectCompactableRange skips micro-fragments and picks largest qualifying raw run', async () => {
  const header = buildSessionHeader('session-autofold-fragments' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  // Turn 1: big raw span (will become b1).
  push('turn/start', { turn: 1 })
  push('user/message', { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn1 ' + 'a'.repeat(4000) }] }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'reply1 ' + 'b'.repeat(4000) }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Turn 2: tiny 1-message nudge micro-fragment (will sit between b1 and b2).
  push('turn/start', { turn: 2 })
  push('user/message', { role: 'user', id: 'n2', source: { kind: 'plugin:acp-nudge' }, content: [{ type: 'text', text: '⚠️ Context limit reached ' + 'n'.repeat(1200) }] }, { surfaceOp: 'append' })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  // Turn 3: another raw span (will become b2).
  push('turn/start', { turn: 3 })
  push('user/message', { role: 'user', id: 'u3', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn3 ' + 'c'.repeat(2000) }] }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 3, step: 1,
    message: { role: 'assistant', id: 'a3', content: [{ type: 'text', text: 'reply3 ' + 'd'.repeat(2000) }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 3, reason: { kind: 'completed' } })
  // Turn 4: large raw run (4 messages, >> 4000 tokens).
  push('turn/start', { turn: 4 })
  push('user/message', { role: 'user', id: 'u4', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn4 ' + 'e'.repeat(6000) }] }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 4, step: 1,
    message: { role: 'assistant', id: 'a4a', content: [{ type: 'text', text: 'r4a ' + 'f'.repeat(6000) }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  push('user/message', { role: 'user', id: 'u4b', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn4b ' + 'g'.repeat(6000) }] }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 4, step: 2,
    message: { role: 'assistant', id: 'a4b', content: [{ type: 'text', text: 'r4b ' + 'h'.repeat(6000) }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 4, reason: { kind: 'completed' } })
  // Turn 5: retained latest turn.
  push('turn/start', { turn: 5 })
  push('user/message', { role: 'user', id: 'u5', source: { kind: 'user' }, content: [{ type: 'text', text: 'latest turn' }] }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 5, step: 1,
    message: { role: 'assistant', id: 'a5', content: [{ type: 'text', text: 'latest reply' }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 5, reason: { kind: 'completed' } })

  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })
  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 50_000 })
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent

  // Fold turn 1 into b1 so the nudge in turn 2 sits at the leading edge after b1.
  await engine.compactRegion(session.surface.nodes[0]!, session.surface.nodes[1]!, agent)
  // Fold turn 3 into b2 so turn 2's nudge is trapped between b1 and b2.
  const b2Start = session.surface.nodes[2]!
  const b2End = session.surface.nodes[3]!
  await engine.compactRegion(b2Start, b2End, agent)

  // Default first-run hits the 1-message nudge fragment.
  const firstRun = selectCompactableRange(session, 1, 0)
  assert.ok(firstRun !== null)
  assert.ok(isAcpNudgeEvent(eventAtOf(session, firstRun.start)!))

  // Auto-fold options skip the nudge micro-fragment and pick turn 4's large raw run.
  const picked = selectCompactableRange(session, 1, 0, {
    minMessages: MIN_AUTOFOLD_MESSAGES,
    minTokens: MIN_AUTOFOLD_TOKENS,
    strategy: 'largest',
  })
  assert.ok(picked !== null)
  assert.ok(!isAcpNudgeEvent(eventAtOf(session, picked.start)!))
  const span = session.surface.nodes.filter((s) => s >= picked.start && s <= picked.end)
  assert.equal(span.length, 4)
})

test('compileCheckpoint filters acp-nudge injections and strictly enforces maxChars', () => {
  const header = buildSessionHeader('session-nudge-filter' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  push('turn/start', { turn: 1 })
  push('user/message', { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'REAL_USER_PROMPT ' + 'u'.repeat(1000) }] }, { surfaceOp: 'append' })
  for (let i = 0; i < 20; i += 1) {
    push('user/message', { role: 'user', id: `nudge-${i}`, source: { kind: 'plugin:acp-nudge' }, content: [{ type: 'text', text: `NUDGE_SECRET_${i} ` + 'x'.repeat(1200) }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn: 1, step: i + 1,
      message: { role: 'assistant', id: `a-${i}`, content: [{ type: 'text', text: `assistant note ${i} error failed ` + 'z'.repeat(800) }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
    }, { surfaceOp: 'append' })
  }
  push('user/message', { role: 'user', id: 'legacy-nudge', source: { kind: 'user' }, content: [{ type: 'text', text: '⚠️ Context limit reached — compress now. LEGACY_NUDGE_MARKER' }] }, { surfaceOp: 'append' })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })
  const text = compileCheckpoint(session, session.surface.nodes, {
    topic: 'automatic pressure fold',
    kernelBlockId: 'b99',
  })
  assert.ok(!text.includes('NUDGE_SECRET_'))
  assert.ok(!text.includes('LEGACY_NUDGE_MARKER'))
  assert.match(text, /REAL_USER_PROMPT/)
  assert.ok(text.length <= DEFAULT_CHECKPOINT_MAX_CHARS, `expected length <= ${DEFAULT_CHECKPOINT_MAX_CHARS}, got ${text.length}`)

  const tight = compileCheckpoint(session, session.surface.nodes, { maxChars: 900, topic: 'tight cap' })
  assert.ok(tight.length <= 900, `expected length <= 900, got ${tight.length}`)
})

test('rollup effectiveTokenCount preserves underlying raw token totals across tier 2 and tier 3', async () => {
  const header = buildSessionHeader('session-rollup-tokens' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let turn = 1; turn <= 5; turn += 1) {
    push('turn/start', { turn })
    push('user/message', { role: 'user', id: `u${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text: `q${turn} ` + 'a'.repeat(4000) }] }, { surfaceOp: 'append' })
    push('assistant/message', {
      turn, step: 1,
      message: { role: 'assistant', id: `a${turn}`, content: [{ type: 'text', text: `r${turn} ` + 'b'.repeat(4000) }], source: { kind: 'model', provider: 'test', model: 'test' } },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
    }, { surfaceOp: 'append' })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })
  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 50_000 })
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as unknown as Agent

  // Fold turns 1, 2 into b1, b2; keep turn 3+4 raw so we can test tier-2 then tier-3.
  const b1 = await engine.compactRegion(session.surface.nodes[0]!, session.surface.nodes[1]!, agent)
  const b2 = await engine.compactRegion(session.surface.nodes[1]!, session.surface.nodes[2]!, agent)
  const b3Raw = await engine.compactRegion(session.surface.nodes[2]!, session.surface.nodes[3]!, agent)
  const b4Raw = await engine.compactRegion(session.surface.nodes[3]!, session.surface.nodes[4]!, agent)
  const rawSum14 = b1.shadowedTokenCount + b2.shadowedTokenCount + b3Raw.shadowedTokenCount + b4Raw.shadowedTokenCount

  // Turn 5 stays retained; only b1..b4 remain before retained tail, so overflow triggers tier-2 rollup -> b5.
  const b5 = await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
  assert.ok(b5 !== null)
  const b5Text = b5.summary?.[0]?.type === 'text' ? b5.summary[0].text : ''
  assert.ok(b5Text.includes('tier-2 rollup'), `expected tier-2 rollup, got: ${b5Text}`)
  assert.ok(b5Text.includes(`≈ ${rawSum14} tok`), `expected tier-2 rollup to report ${rawSum14} tok, got: ${b5Text}`)

  // Append turn 6 so turn 5 becomes foldable, fold turn 5 as b6, then roll up b5+b6 -> b7 (tier 3).
  session.append('turn/start', { turn: 6 })
  session.append('user/message', { role: 'user', id: 'u6' as never, source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 6 latest' }] }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 6, step: 1,
    message: { role: 'assistant', id: 'a6' as never, content: [{ type: 'text', text: 'reply 6 latest' }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 6, reason: { kind: 'completed' } })

  const b6 = await engine.compactRegion(session.surface.nodes[1]!, session.surface.nodes[2]!, agent)
  const expectedTotal = rawSum14 + b6.shadowedTokenCount
  const b7 = await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal)
  assert.ok(b7 !== null)
  const b7Text = b7.summary?.[0]?.type === 'text' ? b7.summary[0].text : ''
  assert.ok(b7Text.includes('tier-3 rollup'), `expected tier-3 rollup, got: ${b7Text}`)
  assert.ok(b7Text.includes(`≈ ${expectedTotal} tok`), `expected tier-3 rollup to report ${expectedTotal} tok, got: ${b7Text}`)
})

