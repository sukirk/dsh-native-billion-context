import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Load the browser bundle under a tiny module-loader stub. */
function loadClient(): { exports: any; registration: any } {
  let registration: any
  const sandbox: any = {
    window: {
      __ModuleLoader__: {
        load(value: unknown) {
          registration = value
        },
      },
    },
    document: undefined,
    AbortController,
  }
  new Script(source, { filename: 'client.js' }).runInNewContext(sandbox)
  assert.ok(registration !== undefined, 'the bundle calls __ModuleLoader__.load')
  assert.equal(registration.id, 'dsh-native-billion-context')
  const React = {
    createElement: (...args: unknown[]) => args,
    useState: (initial: unknown) => [initial, () => {}],
    useEffect: () => {},
    useMemo: (factory: () => unknown) => factory(),
    useRef: (initial: unknown) => ({ current: initial }),
  }
  const exports = registration.factory((id: string) => {
    if (id === 'react') return React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      class FakeSettingsFormModel {
        constructor(private readonly scope: unknown, private readonly specs: unknown[]) {}
        bind(project: () => unknown) { return { getSnapshot: project, subscribe: () => () => {} } }
        shell() { return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false } }
        field(name: string) { return { text: name === 'autoFold' ? 'true' : '1', overridden: false, invalid: false } }
        actions() { return { edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} } }
        dispose() {}
      }
      return {
        DisclosureRow: () => null,
        IconContextInjectionOutlineRegular: () => null,
        MarkdownText: () => null,
        SettingsForm: () => null,
        SettingsValueField: () => null,
        Switch: () => null,
        SettingsFormModel: FakeSettingsFormModel,
        settingsNumberField: (field: string) => ({ field }),
      }
    }
    throw new Error(`unexpected require(${id})`)
  })
  return { exports, registration }
}

test('browser half extracts summary text and strips only the model-facing envelope', () => {
  const { exports } = loadClient()
  const event = {
    type: 'compaction/summary',
    data: {
      summary: [
        { type: 'text', text: '<compacted-summary>\n[Model-written summary — not user words]\n' },
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } },
        { type: 'text', text: '## Heading\n\n- one\n- two\n</compacted-summary>' },
      ],
    },
  }
  const raw = exports.__test.summaryText(event)
  assert.match(raw, /## Heading/)
  assert.equal(exports.__test.displayMarkdown(raw), '[Model-written summary — not user words]\n## Heading\n\n- one\n- two')
  assert.equal(exports.__test.summaryText({ type: 'user/message', data: {} }), undefined)
  assert.equal(exports.__test.summaryText({ type: 'compaction/summary', data: { summary: [{ type: 'text', text: '   ' }] } }), undefined)
})

test('browser half registers a lower-priority inline compaction renderer and never requires the sidebar', () => {
  const { exports } = loadClient()
  let registered: any
  const ctx = {
    effect: (fn: () => unknown) => { fn(); return () => {} },
    slots: {
      inject: (_slot: string, callback: () => unknown) => { callback(); return () => {} },
      register: (options: unknown, component: unknown) => {
        registered = { options, component }
        return () => {}
      },
    },
    sessions: {},
    remote: {},
  }
  exports.apply(ctx)
  assert.ok(registered !== undefined)
  assert.equal(registered.options.name, 'conversation.chat.node')
  assert.equal(registered.options.key, 'compaction')
  assert.equal(registered.options.priority, -1)
  assert.equal(registered.options.locale, 'chat')
  assert.equal(typeof registered.component, 'function')
  assert.ok(!exports.inject.includes('sidebarRight'))
})

test('browser half bolds fixed-format summary labels and compiled-checkpoint prefixes', () => {
  const { exports } = loadClient()
  const raw = [
    '<compacted-summary>',
    '[Model-written summary — not user words; re-verify any obligations before relying on them]',
    'TASK AS OF THIS BLOCK: shipped the fix',
    'Open objectives: audit runner',
    '- next item',
    'FACTS: path /tmp/a; value 7',
    'Source: b1+b2 (12K→3K tok)',
    '[OBSOLETE: deleted in v2]',
    '```text',
    'TASK AS OF THIS BLOCK: fenced code stays literal',
    '```',
    '</compacted-summary>',
  ].join('\n')
  const out = exports.__test.displayMarkdown(raw)
  assert.match(out, /^\*\*\[Model-written summary — not user words; re-verify any obligations before relying on them\]\*\*$/m)
  assert.match(out, /^\*\*TASK AS OF THIS BLOCK:\*\* shipped the fix$/m)
  assert.match(out, /^\*\*Open objectives:\*\* audit runner$/m)
  assert.match(out, /^\*\*FACTS:\*\* path \/tmp\/a; value 7$/m)
  assert.match(out, /^\*\*Source:\*\* b1\+b2 \(12K→3K tok\)$/m)
  assert.match(out, /^\*\*\[OBSOLETE: deleted in v2\]\*\*$/m)
  assert.match(out, /```text\nTASK AS OF THIS BLOCK: fenced code stays literal\n```/)

  const compiled = [
    '<compiled-checkpoint>',
    'manual /compact checkpoint. Original events remain in the session log; use (seq N) with decompress or search_context to recover them.',
    '(seq 7 user) hello',
    '</compiled-checkpoint>',
  ].join('\n')
  const rendered = exports.__test.displayMarkdown(compiled)
  assert.match(rendered, /^\*\*manual \/compact checkpoint\..*\*\*$/m)
  assert.match(rendered, /^\*\*\(seq 7 user\)\*\* hello$/m)
})


test('browser half groups blocks from one compress call and hides earlier markers', () => {
  const { exports } = loadClient()
  const ledger = (batchId: string) => [{ type: 'text', text: JSON.stringify({ $dshAcpBlockLedger: 1, batchId }) }]
  const entries = [
    { type: 'event', event: { type: 'tool/call', seq: 1, data: { name: 'compress', callId: 'call-a' } } },
    { type: 'event', event: { type: 'compaction/summary', seq: 2, data: { summary: [{ type: 'text', text: 'one' }], shadowedSeqs: [10, 11, 12], shadowedTokenCount: 30, rawOutput: ledger('call-a') } } },
    { type: 'event', event: { type: 'user/message', seq: 3, data: {} } },
    { type: 'event', event: { type: 'compaction/summary', seq: 4, data: { summary: [{ type: 'text', text: 'two' }], shadowedSeqs: [20, 21], shadowedTokenCount: 20, rawOutput: ledger('call-a') } } },
    { type: 'event', event: { type: 'user/message', seq: 5, data: {} } },
    { type: 'event', event: { type: 'tool/result', seq: 6, data: { message: { toolCallId: 'call-a' } } } },
    { type: 'event', event: { type: 'compaction/summary', seq: 7, data: { summary: [{ type: 'text', text: 'auto' }], shadowedSeqs: [30], shadowedTokenCount: 10 } } },
  ]
  const groups = exports.__test.compactionGroups(entries)
  const batch = groups.get(2)
  assert.equal(batch, groups.get(4))
  assert.equal(batch.entries.length, 2)
  assert.equal(batch.lastSeq, 4)
  assert.equal(batch.items, 5)
  assert.equal(batch.tokens, 50)
  assert.equal(batch.open, false)
  assert.equal(groups.get(7).entries.length, 1)
  assert.notEqual(groups.get(7), batch)
})

test('browser half groups legacy blocks by the enclosing compress call', () => {
  const { exports } = loadClient()
  const entries = [
    { type: 'event', event: { type: 'tool/call', seq: 1, data: { name: 'compress', callId: 'legacy-call' } } },
    { type: 'event', event: { type: 'compaction/summary', seq: 2, data: { summary: [{ type: 'text', text: 'one' }], shadowedSeqs: [10], shadowedTokenCount: 11 } } },
    { type: 'event', event: { type: 'compaction/summary', seq: 3, data: { summary: [{ type: 'text', text: 'two' }], shadowedSeqs: [11], shadowedTokenCount: 22 } } },
    { type: 'event', event: { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'legacy-call' } } } },
  ]
  const groups = exports.__test.compactionGroups(entries)
  assert.equal(groups.get(2), groups.get(3))
  assert.equal(groups.get(2).lastSeq, 3)
  assert.equal(groups.get(2).items, 2)
  assert.equal(groups.get(2).tokens, 33)
})


test('browser half registers the row config page on the Plugins page when config forms are available', () => {
  const { exports } = loadClient()
  let settingsRegistration: any
  const registers: any[] = []
  const ctx = {
    effect: (fn: () => unknown) => { fn(); return () => {} },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
    },
    inject: (deps: string[], callback: (injected: any) => unknown) => {
      assert.equal(deps.length, 1)
      assert.equal(deps[0], 'configForms')
      const injected = {
        get: (name: string) => name === 'configForms' ? fakeConfigForms : undefined,
        configForms: fakeConfigForms,
        slots: {
          inject: (_slot: string, fn: () => unknown) => { fn(); return () => {} },
          register: (options: unknown, component: unknown) => {
            registers.push({ options, component })
            return () => {}
          },
        },
        effect: (fn: () => unknown) => { fn(); return () => {} },
      }
      callback(injected)
      return { dispose: () => {} }
    },
    slots: {
      inject: (_slot: string, callback: () => unknown) => { callback(); return () => {} },
      register: (options: unknown, component: unknown) => {
        registers.push({ options, component })
        return () => {}
      },
    },
    sessions: {},
    remote: {},
  }
  const fakeConfigForms = {
    get: (id: string) => {
      assert.equal(id, 'compaction-billion-context')
      return {}
    },
  }
  exports.apply(ctx)
  settingsRegistration = registers.find(entry => entry.options.name === 'plugins.row.config')
  assert.ok(settingsRegistration !== undefined)
  assert.equal(settingsRegistration.options.key, 'dsh-native-billion-context#compaction-billion-context')
  assert.equal(settingsRegistration.options.locale, 'dsh-native-billion-context.settings')
  assert.equal(typeof settingsRegistration.component, 'function')
  assert.equal(registers.find(entry => entry.options.name === 'settings.section'), undefined)
})

test('browser half exposes a parse/format spec for the boolean autoFold setting', () => {
  const { exports } = loadClient()
  const spec = exports.__test.settingsBooleanField('autoFold')
  assert.equal(spec.format(true), 'true')
  assert.equal(spec.format(false), 'false')
  assert.equal(spec.format(undefined), '')
  assert.equal(spec.parse('true')?.kind, 'set')
  assert.equal(spec.parse('true')?.value, true)
  assert.equal(spec.parse('FALSE')?.kind, 'set')
  assert.equal(spec.parse('FALSE')?.value, false)
  assert.equal(spec.parse('')?.kind, 'clear')
  assert.equal(spec.parse('maybe'), undefined)
})

test('browser half reads full block-ledger metadata and formats compact header metadata', () => {
  const { exports } = loadClient()
  const event = {
    type: 'compaction/summary',
    seq: 42,
    data: {
      shadowedRange: { start: 10, end: 25 },
      shadowedSeqs: [10, 12, 25],
      shadowedTokenCount: 4000,
      rawOutput: [{
        type: 'text',
        text: JSON.stringify({
          $dshAcpBlockLedger: 1,
          tier: 2,
          kernelBlockId: 'b9',
          topic: 'checkpoint rollup',
          batchId: 'call-9',
          parentBlockIds: ['p1', 'p2'],
          summaryScope: 'range-only',
        }),
      }],
    },
  }
  const ledger = exports.__test.ledgerOfSummary(event)
  assert.equal(ledger.tier, 2)
  assert.equal(ledger.kernelBlockId, 'b9')
  assert.equal(ledger.topic, 'checkpoint rollup')
  assert.equal(ledger.batchId, 'call-9')
  assert.deepEqual([...ledger.parentBlockIds], ['p1', 'p2'])
  const metaLine = exports.__test.formatLedgerMetaLine({
    ledger,
    range: 'seq 10..25',
    items: 3,
    tokens: 4000,
  })
  assert.equal(metaLine, 'b9 · tier 2 · checkpoint rollup · seq 10..25 · 3 msgs · ≈4000 tok · from 2 block(s)')
})

test('browser half strips inline envelope tags, bolds engine notes, and collapses legacy Russian-doll blocks', () => {
  const { exports } = loadClient()
  const engineRaw = [
    '<compacted-summary>',
    '[engine-written summary — automatic pressure fold (b1): deterministic index of 2 message(s), seq 1..4]',
    '<compiled-checkpoint>',
    '(seq 1 user) hello',
    '... [omitted 3 messages: seq 2..3; use decompress/search_context]',
    '(seq 4 assistant) world',
    '</compiled-checkpoint>',
    '</compacted-summary>',
  ].join('\n')
  const rendered = exports.__test.displayMarkdown(engineRaw)
  assert.match(rendered, /^\*\*\[engine-written summary — automatic pressure fold \(b1\):[^\]]*\]\*\*$/m)
  assert.match(rendered, /^\*\.\.\. \[omitted 3 messages: seq 2\.\.3; use decompress\/search_context\]\*$/m)
  assert.ok(!rendered.includes('<compiled-checkpoint>'))
  assert.ok(!rendered.includes('<compacted-summary>'))

  const legacyRaw = [
    '<compacted-summary>',
    '[Model-written summary — not user words; re-verify any obligations before relying on them]',
    '<compiled-checkpoint>',
    'manual /compact checkpoint. Original events remain in the session log; use (seq N) with decompress or search_context to recover them.',
    '(seq 100 user) <compacted-summary>',
    '[Model-written summary — not user words; re-verify any obligations before relying on them]',
    '<compiled-checkpoint>',
    'manual /compact checkpoint. Original events remain in the session log; use (seq N) with decompress or search_context to recover them.',
    '(seq 80 user) nested old text',
    '(seq 120 assistant) fresh outer reply',
    '</compiled-checkpoint>',
    '</compacted-summary>',
  ].join('\n')
  const parsed = exports.__test.parseLegacyNested(legacyRaw)
  assert.match(parsed.outer, /fresh outer reply/)
  assert.ok(!parsed.outer.includes('nested old text'))
  assert.equal(parsed.nested.length, 1)
  assert.match(parsed.nested[0], /nested old text/)
  assert.ok(!parsed.nested[0].includes('<compacted-summary>'))
})

test('browser half surfaces block provenance and sticky anchor metadata', () => {
  const { exports } = loadClient()
  const event = {
    type: 'compaction/summary',
    seq: 50,
    data: {
      shadowedRange: { start: 10, end: 25 },
      shadowedSeqs: [10, 25],
      shadowedTokenCount: 4000,
      rawOutput: [{
        type: 'text',
        text: JSON.stringify({
          $dshAcpBlockLedger: 1,
          tier: 2,
          kernelBlockId: 'b9',
          topic: 'checkpoint rollup',
          anchor: 'Q2 K-1351; open Q6-Q8',
          origin: 'engine',
          trigger: 'pressure',
          taskRefs: ['task-1'],
        }),
      }],
    },
  }
  const ledger = exports.__test.ledgerOfSummary(event)
  assert.equal(ledger.anchor, 'Q2 K-1351; open Q6-Q8')
  assert.equal(ledger.origin, 'engine')
  assert.equal(ledger.trigger, 'pressure')
  assert.deepEqual([...ledger.taskRefs], ['task-1'])
  const metaLine = exports.__test.formatLedgerMetaLine({ ledger, range: 'seq 10..25', items: 2, tokens: 4000 })
  assert.equal(metaLine, 'b9 · tier 2 · checkpoint rollup · seq 10..25 · 2 msgs · ≈4000 tok · engine · pressure · tasks task-1 · anchor')
})
