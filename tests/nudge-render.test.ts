import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { NudgeDecision } from 'acp-kernel'
import { buildNudgeText } from '../src/nudge.ts'
import type { KernelRangeView } from '../src/region.ts'
import { newArraySessionData } from './session-data.ts'

function makeSession(id: string, pairs = 3): Session {
  const header = buildSessionHeader(id as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  for (let i = 0; i < pairs; i += 1) {
    push(
      'user/message',
      { role: 'user', id: `u${i}`, source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i}` }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn: i + 1,
        step: 1,
        message: {
          role: 'assistant',
          id: `a${i}`,
          content: [{ type: 'text', text: `answer ${i}` }],
          source: { kind: 'model', provider: 'test', model: 'test' },
        },
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        stream: [],
      },
      { surfaceOp: 'append' },
    )
  }
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  return Session.fromData(newArraySessionData(log), { mode: 'create' })
}

function decision(overrides: Partial<NudgeDecision> = {}): NudgeDecision {
  return {
    shouldInject: true,
    reason: 'test nudge',
    compressibleRanges: [],
    activeBlockSpans: [],
    contextUsage: 0.8,
    tier: null,
    breakdown: { emergencyOverride: 0, overLimit: 0 } as NudgeDecision['breakdown'],
    ...overrides,
  } as NudgeDecision
}

function kernelRange(startRef: string, endRef: string) {
  return { startRef, endRef, count: 4, tokens: 400, toolPct: 0, textPct: 100 }
}

const M_REF = /\bm\d+\b/

test('nudge renders live kernel ranges as surface seqs and never as m refs', () => {
  const session = makeSession('nudge-render-live')
  const nudge = decision({
    compressibleRanges: [kernelRange('m00001', 'm00006')],
    activeBlockSpans: [{ blockId: 'b19', tier: 3, startRef: 'm00001', endRef: 'm00004' }],
  })
  const view: KernelRangeView = {
    ranges: nudge.compressibleRanges,
    refs: { byRef: { m00001: '0', m00006: '5' } },
  }

  const text = buildNudgeText(nudge, false, session, view)

  assert.match(text, /Compressible ranges \(1, oldest first; exact surface seqs/)
  assert.match(text, /seq 0\.\.0/)
  assert.doesNotMatch(text, M_REF, 'no mNNNNN range, active-block span, or batch-tip mention may leak')
  assert.doesNotMatch(text, /startId|endId/)
})

test('stale kernel ranges that map off-surface render the ref-free no-ranges notice', () => {
  const session = makeSession('nudge-render-stale')
  // Reproduce the 1A shape: the kernel recommends old raw refs and an active
  // block span, but every ref resolves to a seq already removed by folding.
  const nudge = decision({
    compressibleRanges: [kernelRange('m00010', 'm00096')],
    activeBlockSpans: [{ blockId: 'b19', tier: 3, startRef: 'm00001', endRef: 'm00098' }],
  })
  const view: KernelRangeView = {
    ranges: nudge.compressibleRanges,
    refs: { byRef: { m00010: '37', m00096: '334', m00001: '20', m00098: '40' } },
  }

  const text = buildNudgeText(nudge, false, session, view)

  assert.match(text, /\[No specific ranges detected/)
  assert.doesNotMatch(text, /Compressible ranges \(/)
  assert.doesNotMatch(text, /Active blocks \(/)
  assert.doesNotMatch(text, M_REF)
  assert.doesNotMatch(text, /seq 37\.\.334|seq 20\.\.40/)
  // The model-facing tip must stay in the seq dialect and array-only form.
  assert.match(text, /do not retry ranges that were already folded/)
  assert.match(text, /plain-string content is rejected/)
})

test('emergency nudge with stale refs uses the seq example and leaks no kernel refs', () => {
  const session = makeSession('nudge-render-emergency')
  const nudge = decision({
    compressibleRanges: [kernelRange('m00010', 'm00096')],
    activeBlockSpans: [{ blockId: 'b19', tier: 3, startRef: 'm00001', endRef: 'm00098' }],
    breakdown: { emergencyOverride: 1, overLimit: 1 } as NudgeDecision['breakdown'],
  })
  const view: KernelRangeView = {
    ranges: nudge.compressibleRanges,
    refs: { byRef: { m00010: '37', m00096: '334' } },
  }

  const text = buildNudgeText(nudge, true, session, view)

  assert.match(text, /compress\(\{ content: \[\{ startSeq, endSeq, summary \}\] \}\)/)
  assert.doesNotMatch(text, /startId|endId/)
  assert.doesNotMatch(text, /Compressible ranges \(/)
  assert.doesNotMatch(text, M_REF)
})

test('tier nudge renders checkpoint seqs without any kernel range refs', () => {
  const session = makeSession('nudge-render-tier')
  const nudge = decision({
    tier: 2,
    compressibleRanges: [kernelRange('m00010', 'm00096')],
    tierTargetBlocks: [
      {
        blockId: 'b20',
        runId: 'r1',
        tier: 1,
        summary: 'a tier-1 summary',
        directMessageIds: ['0', '1'],
        effectiveMessageIds: ['0', '1'],
        directBlockIds: [],
        compressedTokens: 100,
        survivedCount: 0,
        generation: 'young',
        createdAt: 1,
        active: true,
      },
    ],
  })
  const view: KernelRangeView = {
    ranges: nudge.compressibleRanges,
    refs: { byRef: { m00010: '37', m00096: '334' } },
  }

  const text = buildNudgeText(nudge, false, session, view)

  assert.match(text, /Tier 2: 1 tier-1 block\(s\) distillable/)
  assert.doesNotMatch(text, M_REF)
  assert.doesNotMatch(text, /startId|endId/)
})
