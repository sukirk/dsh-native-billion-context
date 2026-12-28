import test from 'node:test'
import assert from 'node:assert/strict'
import { splitPassages, queryWindows } from '../src/tools.ts'

test('splitPassages keeps every character and exact offsets', () => {
  const text = Array.from({ length: 60 }, (_, i) => `第 ${i} 行：这是一段用于测试的正文内容。`).join('\n')
  const parts = splitPassages(text)
  assert.ok(parts.length > 1)
  for (const part of parts) {
    assert.equal(text.slice(part.start, part.start + part.text.length), part.text)
  }
  assert.equal(parts.map((p) => p.text).join('\n'), text)
})

test('splitPassages hard-splits an overlong single line', () => {
  const line = '甲'.repeat(6000)
  const parts = splitPassages(line)
  assert.ok(parts.length >= 3)
  assert.equal(parts.map((p) => p.text).join(''), line)
  for (const part of parts) assert.ok(part.text.length <= 2400)
})

test('splitPassages leaves short text as one passage', () => {
  const parts = splitPassages('一行短文本')
  assert.deepEqual(parts, [{ start: 0, text: '一行短文本' }])
})

test('queryWindows returns merged windows around every term', () => {
  const text = `${'x'.repeat(500)}ALPHA${'y'.repeat(800)}BETA${'z'.repeat(500)}`
  const windows = queryWindows(text, 'ALPHA BETA', 100, 6)
  assert.equal(windows.length, 2)
  assert.ok(text.slice(windows[0].start, windows[0].end).includes('ALPHA'))
  assert.ok(text.slice(windows[1].start, windows[1].end).includes('BETA'))
  // overlapping hits merge instead of repeating the same region
  const merged = queryWindows(`${'a'.repeat(100)}KEY${'b'.repeat(20)}KEY`, 'KEY', 60, 6)
  assert.equal(merged.length, 1)
})

test('queryWindows caps the number of windows and returns none for absent terms', () => {
  const text = Array.from({ length: 40 }, (_, i) => `NEEDLE ${i} ${'p'.repeat(300)}`).join('')
  assert.ok(queryWindows(text, 'NEEDLE', 20, 3).length <= 3)
  assert.deepEqual(queryWindows(text, 'NO-SUCH-TERM', 20, 6), [])
})

import { extrasOf } from '../src/tools.ts'

test('extrasOf derives rules, retired blocks and rewrites from tool calls', () => {
  const events = [
    { seq: 0, type: 'tool/call', data: { name: 'acp_rule', arguments: { rule: 'always cite the seq' } } },
    { seq: 1, type: 'tool/call', data: { name: 'acp_rule', arguments: { delete: 'r1' } } },
    { seq: 2, type: 'tool/call', data: { name: 'acp_rule', arguments: JSON.stringify({ rule: 'keep answers short' }) } },
    { seq: 3, type: 'tool/call', data: { name: 'acp_retire', arguments: { blockId: 'b1' } } },
    { seq: 4, type: 'tool/call', data: { name: 'acp_rewrite', arguments: { blockId: 'b2', summary: 'override' } } },
    { seq: 5, type: 'tool/call', data: { name: 'acp_restore', arguments: { blockId: 'b1' } } },
  ]
  const session = { snapshotEvents: () => events, eventAt: (i: number) => events[i] }
  const ex = extrasOf(session as never)
  assert.deepEqual([...ex.rules.values()], ['keep answers short'])
  assert.equal(ex.retired.has('b1'), false)
  assert.equal(ex.rewritten.get('b2'), 'override')
})

test('extrasOf caches per snapshot and sees new calls after a new snapshot', () => {
  const first = [{ seq: 0, type: 'tool/call', data: { name: 'acp_rule', arguments: { rule: 'a' } } }]
  const second = [...first, { seq: 1, type: 'tool/call', data: { name: 'acp_rule', arguments: { rule: 'b' } } }]
  let snap: unknown[] = first
  const session = { snapshotEvents: () => snap, eventAt: (i: number) => (snap as any)[i] }
  assert.equal(extrasOf(session as never).rules.size, 1)
  snap = second
  assert.equal(extrasOf(session as never).rules.size, 2)
})

import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import AcpCompactionEngine from '../src/index.ts'
import { makeTools } from '../src/tools.ts'
import { AcpStateStore } from '../src/state.ts'
import { newArraySessionData } from './session-data.ts'

test('decompress targeted mode emits compact header by default and full summary only when requested', async () => {
  const header = buildSessionHeader('session-decompress-header' as never, { cwd: '/tmp' })
  const events: SessionEvent[] = []
  let seq = 0
  const push = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
    events.push({ type, seq, time: seq, data, ...extra } as unknown as SessionEvent)
    seq += 1
  }
  push('turn/start', { turn: 1 })
  push('user/message', { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'SUPER_LONG_SUMMARY_BODY ' + 'alpha '.repeat(200) }] }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'before NEEDLE_TARGET after' }], source: { kind: 'model', provider: 'test', model: 'test' } },
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }, stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const log = checkSessionLog(header.id, header, events, undefined, 'snapshot')
  const session = Session.fromData(newArraySessionData(log), { mode: 'create' })

  const engine = new AcpCompactionEngine(new Context(), { modelContextLimit: 50_000 })
  const agent = {
    session,
    options: { provider: 'test', model: 'test' },
    ctx: { get: () => undefined },
    runMaintenance: async (fn: (signal: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal),
  } as never
  const folded = await engine.compactRegion(session.surface.nodes[0]!, session.surface.nodes[1]!, agent)
  const targetSeq = folded.shadowedSeqs[1]!
  const tools = makeTools({
    kernel: {} as never,
    store: new AcpStateStore(),
    modelContextLimit: 50_000,
    compressCallIdsToHide: new Set(),
  })
  const decompress = tools.find((tool) => tool.name === 'decompress')!

  const shortOut = await decompress.execute({ seq: targetSeq, query: 'NEEDLE_TARGET' } as never, { agent } as never) as { text: string }
  assert.match(shortOut.text, /^Block [0-9a-f-]+ \(b1, tier 1, compactRegion\):/)
  assert.ok(!shortOut.text.includes('SUPER_LONG_SUMMARY_BODY'))
  assert.ok(shortOut.text.includes('NEEDLE_TARGET'))

  const fullOut = await decompress.execute({ seq: targetSeq, query: 'NEEDLE_TARGET', includeSummary: true } as never, { agent } as never) as { text: string }
  assert.ok(fullOut.text.includes('SUPER_LONG_SUMMARY_BODY'))
})
