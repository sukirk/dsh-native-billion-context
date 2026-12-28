/**
 * dsh-native-billion-context — browser half.
 *
 * The stock DSH chat compaction marker opens its summary in the right sidebar.
 * That click behavior lives in the host chat UI; the native compaction backend
 * only writes the `compaction/summary` event. This browser half opts the
 * automatic compaction marker into an inline disclosure: clicking it toggles
 * the summary in place and renders the summary Markdown with the host's
 * `MarkdownText` renderer. It does not call `ctx.sidebarRight` at all.
 *
 * The renderer shadows the stock `conversation.chat.node` key `compaction` at
 * a lower priority (the keyed-slot registry renders the lowest priority). It
 * reuses the host's shared `DisclosureRow` for the header and the context
 * injection row's exact body geometry/tokens, so it follows the host's
 * disclosure styling instead of introducing a separate pill/card style.
 */
window.__ModuleLoader__.load({
  id: 'dsh-native-billion-context',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const {
      DisclosureRow,
      IconContextInjectionOutlineRegular,
      MarkdownText,
      SettingsForm,
      SettingsFormModel,
      SettingsValueField,
      Switch,
      settingsNumberField,
    } = require('@deepseek-ai/dsh-client-ui-primitives');

    const SLOT = 'conversation.chat.node';
    const KEY = 'compaction';
    /** Keyed slots render the lowest priority; the stock entry is at 0. */
    const PRIORITY = -1;

    // ContextInjectionRow.module.css tokens: separator dot and secondary text.
    const sepStyle = {
      flex: 'none',
      width: '2px',
      height: '2px',
      margin: '0 8px',
      borderRadius: '1px',
      background: 'var(--dsw-alias-label-caption)',
    };
    const summaryStyle = {
      flex: '1 1 auto',
      minWidth: 0,
      overflow: 'hidden',
      color: 'var(--dsw-alias-label-tertiary)',
      fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
      lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    };
    // ContextInjectionRow.module.css `.body`: the shared disclosure body box.
    const bodyStyle = {
      boxSizing: 'border-box',
      width: 'calc(100% - 22px - var(--dsh-content-font-delta, 0px))',
      maxHeight: '141px',
      margin: '4px 0 0 calc(22px + var(--dsh-content-font-delta, 0px))',
      overflow: 'auto',
      padding: '10px 16px 12px 12px',
      border: 'none',
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-alias-markdown-code-block)',
      color: 'var(--dsw-alias-label-tertiary)',
      // ContextInjectionRow's `.body` typography: form bodies inherit it from
      // the scrollport. Loaded Markdown can still supply its own compact text
      // classes; the not-yet-loaded/error template uses this exact face.
      font: '400 11px/16px var(--ds-font-family-code)',
    };
    // ContextInjectionRow's `.text`: the same pre-wrap secondary text used for
    // a not-yet-loaded summary placeholder and the read-failure message.
    const bodyTextStyle = {
      margin: 0,
      color: 'var(--dsw-alias-label-secondary)',
      font: 'inherit',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
    };

    /** Extract text blocks from a compaction/summary event without touching media. */
    function summaryText(event) {
      if (event.type !== 'compaction/summary') return undefined;
      const data = event.data;
      if (typeof data !== 'object' || data === null || !('summary' in data) || !Array.isArray(data.summary)) return undefined;
      const text = [];
      for (const block of data.summary) {
        if (typeof block !== 'object' || block === null || !('type' in block)) return undefined;
        if (block.type !== 'text') continue;
        if (!('text' in block) || typeof block.text !== 'string') return undefined;
        text.push(block.text);
      }
      const markdown = text.join('');
      return markdown.trim() === '' ? undefined : markdown;
    }

    /** A tool result's call id, across the host's message/source shapes. */
    function toolCallIdOfResult(event) {
      const data = event.type === 'tool/result' ? event.data : undefined
      if (data === null || typeof data !== 'object') return undefined
      const message = data.message
      if (message !== null && typeof message === 'object') {
        if (typeof message.toolCallId === 'string') return message.toolCallId
        const source = message.source
        if (source !== null && typeof source === 'object' && typeof source.callId === 'string') return source.callId
      }
      return typeof data.callId === 'string' ? data.callId : undefined
    }

    /** Read the structured durable block-ledger payload from a compaction/summary event. */
    function ledgerOfSummary(event) {
      const data = event && event.type === 'compaction/summary' ? event.data : undefined
      if (data === null || typeof data !== 'object') return undefined
      const rawOutput = data.rawOutput
      if (!Array.isArray(rawOutput)) return undefined
      for (const block of rawOutput) {
        if (block === null || typeof block !== 'object') continue
        if (block.type !== 'text' || typeof block.text !== 'string') continue
        let parsed
        try {
          parsed = JSON.parse(block.text)
        } catch {
          continue
        }
        if (parsed === null || typeof parsed !== 'object') continue
        if (parsed.$dshAcpBlockLedger === 1) {
          return {
            tier: parsed.tier === 1 || parsed.tier === 2 || parsed.tier === 3 ? parsed.tier : undefined,
            kernelBlockId: typeof parsed.kernelBlockId === 'string' && parsed.kernelBlockId !== '' ? parsed.kernelBlockId : undefined,
            topic: typeof parsed.topic === 'string' && parsed.topic !== '' ? parsed.topic : undefined,
            batchId: typeof parsed.batchId === 'string' && parsed.batchId !== '' ? parsed.batchId : undefined,
            parentBlockIds: Array.isArray(parsed.parentBlockIds)
              ? parsed.parentBlockIds.filter((id) => typeof id === 'string' && id !== '')
              : [],
            summaryScope: parsed.summaryScope === 'range-only' || parsed.summaryScope === 'conversation'
              ? parsed.summaryScope
              : undefined,
            anchor: typeof parsed.anchor === 'string' && parsed.anchor !== '' ? parsed.anchor : undefined,
            origin: parsed.origin === 'model' || parsed.origin === 'engine' || parsed.origin === 'timeline'
              ? parsed.origin
              : undefined,
            trigger: typeof parsed.trigger === 'string' && parsed.trigger !== '' ? parsed.trigger : undefined,
            taskRefs: Array.isArray(parsed.taskRefs)
              ? parsed.taskRefs.filter((id) => typeof id === 'string' && id !== '')
              : [],
          }
        }
      }
      return undefined
    }

    /** Read the compress-call batch id out of the durable block-ledger payload. */
    function batchIdOfSummary(event) {
      return ledgerOfSummary(event)?.batchId
    }

    /** Format a short range label (`seq A..B`) from a compaction/summary event. */
    function rangeLabelOfSummary(event) {
      const data = event && event.type === 'compaction/summary' ? event.data : undefined
      if (data === null || typeof data !== 'object') return undefined
      const r = data.shadowedRange
      if (r && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end)) {
        return r.start === r.end ? `seq ${r.start}` : `seq ${r.start}..${r.end}`
      }
      if (Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.length > 0) {
        const first = data.shadowedSeqs[0]
        const last = data.shadowedSeqs[data.shadowedSeqs.length - 1]
        if (Number.isSafeInteger(first) && Number.isSafeInteger(last)) {
          return first === last ? `seq ${first}` : `seq ${first}..${last}`
        }
      }
      return undefined
    }

    /**
     * Group compaction summaries that belong to one compress call.
     *
     * New blocks carry the tool call id in their ledger `batchId`; legacy blocks
     * are grouped by the enclosing `tool/call compress … tool/result` window.
     * Only summaries present in the loaded event window participate, so a
     * partially loaded history never invents blocks.
     */
    const groupIndexCache = new WeakMap()
    function compactionGroups(entries) {
      if (!Array.isArray(entries)) return new Map()
      const cached = groupIndexCache.get(entries)
      if (cached !== undefined) return cached
      const groups = new Map()
      const openCalls = new Map()
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object' || entry.type !== 'event') continue
        const event = entry.event
        if (event === null || typeof event !== 'object') continue
        if (event.type === 'tool/call') {
          const data = event.data
          if (data !== null && typeof data === 'object' && data.name === 'compress' && typeof data.callId === 'string') {
            openCalls.set(data.callId, true)
          }
          continue
        }
        if (event.type === 'tool/result') {
          const callId = toolCallIdOfResult(event)
          if (callId !== undefined) openCalls.delete(callId)
          continue
        }
        if (event.type !== 'compaction/summary') continue
        const data = event.data
        if (data === null || typeof data !== 'object' || !Array.isArray(data.summary)) continue
        let callId = batchIdOfSummary(event)
        if (callId === undefined) {
          const open = [...openCalls.keys()]
          callId = open.length > 0 ? open[open.length - 1] : undefined
        }
        const key = callId === undefined ? `summary:${event.seq}` : `compress:${callId}`
        let list = groups.get(key)
        if (list === undefined) {
          list = []
          groups.set(key, list)
        }
        const items = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : null
        const tokens = Number.isSafeInteger(data.shadowedTokenCount) && data.shadowedTokenCount >= 0
          ? data.shadowedTokenCount
          : null
        const ledger = ledgerOfSummary(event)
        const range = rangeLabelOfSummary(event)
        list.push({ seq: event.seq, event, items, tokens, ledger, range })
      }
      const index = new Map()
      for (const [key, list] of groups) {
        list.sort((left, right) => left.seq - right.seq)
        let items = 0
        let tokens = 0
        let itemsOk = true
        let tokensOk = true
        for (const item of list) {
          if (item.items === null) itemsOk = false
          else items += item.items
          if (item.tokens === null) tokensOk = false
          else tokens += item.tokens
        }
        const callId = key.startsWith('compress:') ? key.slice('compress:'.length) : undefined
        const info = {
          key,
          entries: list,
          lastSeq: list[list.length - 1].seq,
          items: itemsOk ? items : null,
          tokens: tokensOk ? tokens : null,
          open: callId !== undefined && openCalls.has(callId),
        }
        for (const item of list) index.set(item.seq, info)
      }
      groupIndexCache.set(entries, index)
      return index
    }

    /** Subscribe to the session event window; unrelated live chunks are ignored. */
    function useEventWindow(getEventSource) {
      const source = typeof getEventSource === 'function' ? getEventSource() : undefined
      const [eventWindow, setEventWindow] = React.useState(() => source ? source.getSnapshot() : undefined)
      const openRef = React.useRef(false)
      React.useEffect(() => {
        if (source === undefined) {
          setEventWindow(undefined)
          return undefined
        }
        setEventWindow(source.getSnapshot())
        return source.subscribe(() => {
          const next = source.getSnapshot()
          const change = next ? next.change : undefined
          if (change !== undefined && change.kind === 'append' && !openRef.current) return
          setEventWindow(next)
        })
      }, [source])
      return [eventWindow, openRef]
    }

    const SUMMARY_NOTE = '[Model-written summary — not user words; re-verify any obligations before relying on them]'
    const ENGINE_NOTE = /^(\s*)(\[engine-written summary[^\]]*\])(.*)$/
    const OMITTED_NOTE = /^(\s*)(\.\.\. \[omitted [^\]]*\])(.*)$/
    const FIXED_LABEL = /^(\s*(?:[-*+]\s+)?)(TASK AS OF THIS BLOCK:|Open objectives:|FACTS:|Source:)(?=$|\s)/
    const SEQ_PREFIX = /^(\s*)(\(seq \d+ [^)]*\))(?=\s)/
    const STATUS_MARKER = /^(\s*(?:[-*+]\s+)?)(\[(?:SUPERSEDED by|OBSOLETE:)[^\]]*\])(?=$|\s)/
    const INLINE_ENVELOPE_TAG = /<\/?(?:compacted-summary|compiled-checkpoint)>/g

    function emphasizeFixedLabels(markdown) {
      let fence = null
      const lines = markdown.split('\n').map((line) => {
        const trimmed = line.trimStart()
        if (fence === null) {
          if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
            fence = trimmed.startsWith('```') ? '`' : '~'
            return line
          }
        } else {
          if (trimmed.startsWith(fence.repeat(3))) fence = null
          return line
        }
        const indent = /^\s*/.exec(line)[0]
        if (line.trim() === SUMMARY_NOTE) return `${indent}**${SUMMARY_NOTE}**`
        const engineNote = ENGINE_NOTE.exec(line)
        if (engineNote !== null) return `${engineNote[1]}**${engineNote[2]}**${engineNote[3]}`
        const omittedNote = OMITTED_NOTE.exec(line)
        if (omittedNote !== null) return `${omittedNote[1]}*${omittedNote[2]}*${omittedNote[3]}`
        if (trimmed.startsWith('manual /compact checkpoint.')) return `${indent}**${line.trim()}**`
        const seq = SEQ_PREFIX.exec(line)
        if (seq !== null) return `${seq[1]}**${seq[2]}**${line.slice(seq[0].length)}`
        const status = STATUS_MARKER.exec(line)
        if (status !== null) return `${status[1]}**${status[2]}**${line.slice(status[0].length)}`
        const label = FIXED_LABEL.exec(line)
        if (label !== null) return `${label[1]}**${label[2]}**${line.slice(label[0].length)}`
        return line
      })
      return lines.join('\n')
    }

    function displayMarkdown(text) {
      const cleaned = text
        .split('\n')
        .filter((line) => {
          const trimmed = line.trim();
          return trimmed !== '<compacted-summary>'
            && trimmed !== '</compacted-summary>'
            && trimmed !== '<compiled-checkpoint>'
            && trimmed !== '</compiled-checkpoint>';
        })
        .map((line) => line.replace(INLINE_ENVELOPE_TAG, '').replace(/\s+$/, ''))
        .join('\n')
        .trim();
      return emphasizeFixedLabels(cleaned);
    }

    /**
     * Split a legacy Russian-doll checkpoint into clean outer lines and
     * collapsible nested boilerplate blocks so old history renders cleanly
     * without rewriting any session log on disk.
     */
    function parseLegacyNested(text) {
      const lines = displayMarkdown(text).split('\n')
      const outer = []
      const nested = []
      let seenTopNote = false
      let inNested = false
      let nestedBuf = []
      const flushNested = () => {
        if (nestedBuf.length > 0) {
          nested.push(nestedBuf.join('\n').trim())
          nestedBuf = []
        }
        inNested = false
      }
      for (const line of lines) {
        const plain = line.replace(/\*\*/g, '').trim()
        const isNestedMarker = plain.includes('[Model-written summary — not user words')
          || plain.includes('manual /compact checkpoint. Original events remain')
        const isSeqWrapper = /^\(seq \d+ user\)/.test(plain) && isNestedMarker
        if (isSeqWrapper) {
          flushNested()
          inNested = true
          nestedBuf.push(line)
          seenTopNote = true
          continue
        }
        if (isNestedMarker) {
          if (!seenTopNote) {
            seenTopNote = true
            outer.push(line)
          } else {
            if (!inNested) inNested = true
            nestedBuf.push(line)
          }
          continue
        }
        if (inNested) {
          // End nested boilerplate once we hit a fresh non-nested top-level entry.
          if (/^\(seq \d+ (?!user\))/.test(plain) || /^-\s+b\d+\s+\(seq \d+\)/.test(plain) || plain.startsWith('... [omitted ')) {
            flushNested()
            outer.push(line)
          } else {
            nestedBuf.push(line)
          }
          continue
        }
        outer.push(line)
      }
      flushNested()
      return {
        outer: outer.join('\n').trim(),
        nested: nested.filter((s) => s.length > 0),
      }
    }

    function formatLedgerMetaLine(item) {
      const parts = []
      const ledger = item && item.ledger
      if (ledger && ledger.kernelBlockId) parts.push(ledger.kernelBlockId)
      if (ledger && ledger.tier !== undefined) parts.push(`tier ${ledger.tier}`)
      if (ledger && ledger.topic) parts.push(ledger.topic)
      if (item && item.range) parts.push(item.range)
      if (item && Number.isSafeInteger(item.items)) parts.push(`${item.items} msgs`)
      if (item && Number.isSafeInteger(item.tokens) && item.tokens >= 0) parts.push(`≈${item.tokens} tok`)
      if (ledger && Array.isArray(ledger.parentBlockIds) && ledger.parentBlockIds.length > 0) {
        parts.push(`from ${ledger.parentBlockIds.length} block(s)`)
      }
      if (ledger && ledger.origin) parts.push(ledger.origin)
      if (ledger && ledger.trigger) parts.push(ledger.trigger)
      if (ledger && Array.isArray(ledger.taskRefs) && ledger.taskRefs.length > 0) {
        parts.push(`tasks ${ledger.taskRefs.join(', ')}`)
      }
      if (ledger && ledger.anchor) parts.push('anchor')
      return parts.length > 0 ? parts.join(' · ') : undefined
    }

    function markdownLabels(t) {
      return {
        code: {
          copyLabel: t('copy'),
          copiedLabel: t('copied'),
          toolbarLabels: {
            codeLabel: t('codeBlock.title'),
            wrapLabel: t('codeBlock.wrap'),
            unwrapLabel: t('codeBlock.unwrap'),
          },
        },
        footnotes: t('markdown.footnotes'),
      };
    }

    // Plugin-page settings: the six engine knobs, written through the host's
    // own config form (profile entry id below), not by editing YAML by hand.
    const SETTINGS_ENTRY_ID = 'compaction-billion-context';
    const SETTINGS_ROW_KEY = 'dsh-native-billion-context#compaction-billion-context';
    const SETTINGS_NS = 'dsh-native-billion-context.settings';
    const SETTINGS_INPUTS = [
      'modelContextLimit',
      'autoFold',
      'nudgeMinContextLimitPct',
      'nudgeMaxContextLimitPct',
      'nudgeEmergencyThresholdPct',
      'maxOverflowRetries',
    ];

    const SETTINGS_COPY = {
      en: {
        description: 'Model-driven context folding for DeepSeek Harness.',
        modelContextLimit: 'Context budget (tokens)',
        modelContextLimitHint: 'Sustainable input budget in tokens. Default 128000; set 0 to auto-detect the live route window.',
        autoFold: 'Automatic checkpoint folding',
        autoFoldHint: 'At 90% of the budget, fold the oldest eligible range with a deterministic compiled checkpoint (no model call).',
        nudgeMinContextLimitPct: 'Lower nudge bound',
        nudgeMinContextLimitPctHint: 'Fraction of the budget where the advisory nudge starts.',
        nudgeMaxContextLimitPct: 'Over-budget nudge line',
        nudgeMaxContextLimitPctHint: 'Fraction of the budget where the over-budget nudges appear.',
        nudgeEmergencyThresholdPct: 'Emergency nudge threshold',
        nudgeEmergencyThresholdPctHint: 'Fraction of the budget where the emergency nudge appears. Normal and emergency nudges share at most three injections per turn, at least two steps apart.',
        maxOverflowRetries: 'Overflow recovery retries',
        maxOverflowRetriesHint: 'Provider-confirmed context-overflow recoveries allowed for one unrelieved overflow.',
        overridden: 'Overridden',
        reset: 'Reset',
        save: 'Save',
        saving: 'Saving…',
        saveFailed: 'The settings could not be saved. Check the values and try again.',
        readOnly: 'This profile is read-only.',
        unavailable: 'The engine settings are unavailable until the plugin is loaded.',
        invalidNumber: 'Enter a valid number.',
        invalidBoolean: 'Enter true or false.',
      },
      zh: {
        description: 'DeepSeek Harness 的模型驱动上下文折叠引擎。',
        modelContextLimit: '上下文预算（tokens）',
        modelContextLimitHint: '可持续输入预算（tokens）。默认 128000；设为 0 时自动探测实时路由窗口。',
        autoFold: '自动检查点折叠',
        autoFoldHint: '达到预算的 90% 时，用确定性编译检查点折叠最旧的可折叠区间（不调用模型）。',
        nudgeMinContextLimitPct: '提示下界',
        nudgeMinContextLimitPctHint: '开始发送建议性 nudge 时占预算的比例。',
        nudgeMaxContextLimitPct: '超预算提示线',
        nudgeMaxContextLimitPctHint: '出现超预算提示时占预算的比例。',
        nudgeEmergencyThresholdPct: '紧急提示阈值',
        nudgeEmergencyThresholdPctHint: '出现紧急提示时占预算的比例；普通与紧急提示合计每用户轮次最多三次，至少间隔两个 step。',
        maxOverflowRetries: '上下文溢出恢复重试',
        maxOverflowRetriesHint: '一次未解除的上下文溢出允许的、由提供方确认的恢复次数。',
        overridden: '已覆盖',
        reset: '重置',
        save: '保存',
        saving: '正在保存…',
        saveFailed: '设置未能保存，请检查数值后重试。',
        readOnly: '当前 profile 为只读。',
        unavailable: '插件加载后即可编辑引擎设置。',
        invalidNumber: '请输入有效数字。',
        invalidBoolean: '请输入 true 或 false。',
      },
    };

    /** Plain boolean field spec for the host staged settings form. */
    function settingsBooleanField(field) {
      return {
        field,
        format: (value) => (value === true ? 'true' : value === false ? 'false' : ''),
        parse: (text) => {
          const value = String(text).trim().toLowerCase();
          if (value === '') return { kind: 'clear' };
          if (value === 'true') return { kind: 'set', value: true };
          if (value === 'false') return { kind: 'set', value: false };
          return undefined;
        },
      };
    }

    function settingsFormLabels(t) {
      return {
        unavailable: t('unavailable'),
        readOnly: t('readOnly'),
        saveFailed: t('saveFailed'),
        save: t('save'),
        saving: t('saving'),
      };
    }

    function BillionContextSettings(props) {
      const { t, useBillionContextSettings, edit, resetField, save, discard, view } = props;
      const state = useBillionContextSettings((snapshot) => snapshot);
      if (view === 'summary') return t('description');
      const disabled = !state.writable;
      const textField = (name, labelKey, hintKey, numeric) => React.createElement(SettingsValueField, {
        key: name,
        id: `nbc-setting-${name}`,
        label: t(labelKey),
        hint: t(hintKey),
        overriddenLabel: t('overridden'),
        resetLabel: t('reset'),
        invalidLabel: numeric ? t('invalidNumber') : t('invalidBoolean'),
        numeric: numeric === true,
        disabled,
        ...state[name],
        onEdit: (text) => edit(name, text),
        onReset: () => resetField(name),
      });

      const autoFold = state.autoFold;
      const autoFoldRow = React.createElement('div', {
        key: 'autoFold',
        'data-nbc-setting': 'autoFold',
        style: { display: 'flex', flexDirection: 'column', gap: '6px' },
      },
        React.createElement('div', {
          style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' },
        },
          React.createElement('span', {
            style: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
          }, t('autoFold')),
          React.createElement('div', {
            style: { display: 'flex', alignItems: 'center', gap: '8px' },
          },
            autoFold.overridden
              ? React.createElement('button', {
                  type: 'button',
                  disabled,
                  onClick: () => resetField('autoFold'),
                  style: {
                    border: 'none',
                    padding: 0,
                    background: 'none',
                    color: 'var(--dsw-alias-label-secondary)',
                    font: 'inherit',
                    fontSize: '12px',
                    cursor: disabled ? 'default' : 'pointer',
                  },
                }, t('reset'))
              : null,
            React.createElement(Switch, {
              checked: autoFold.text === 'true',
              label: t('autoFold'),
              disabled,
              onChange: (next) => edit('autoFold', String(next)),
            })
          )
        ),
        React.createElement('p', {
          style: {
            margin: 0,
            fontSize: '12px',
            lineHeight: 1.5,
            color: 'var(--dsw-alias-label-tertiary)',
          },
        }, t('autoFoldHint'))
      );

      const fields = [
        textField('modelContextLimit', 'modelContextLimit', 'modelContextLimitHint', true),
        autoFoldRow,
        textField('nudgeMinContextLimitPct', 'nudgeMinContextLimitPct', 'nudgeMinContextLimitPctHint', true),
        textField('nudgeMaxContextLimitPct', 'nudgeMaxContextLimitPct', 'nudgeMaxContextLimitPctHint', true),
        textField('nudgeEmergencyThresholdPct', 'nudgeEmergencyThresholdPct', 'nudgeEmergencyThresholdPctHint', true),
        textField('maxOverflowRetries', 'maxOverflowRetries', 'maxOverflowRetriesHint', true),
      ];

      return React.createElement('div', {
        'data-nbc-settings': 'true',
        style: { display: 'flex', flexDirection: 'column', gap: '16px' },
      },
        React.createElement(SettingsForm, {
          labels: settingsFormLabels(t),
          state,
          onSave: save,
          onDiscard: discard,
        }, fields)
      );
    }

    /** Register the engine settings on the Plugins page as the component row's configuration page. */
    function registerSettings(ctx, t) {
      if (typeof ctx.inject !== 'function') return;
      ctx.inject(['configForms'], (injected) => {
        const configForms = typeof injected.get === 'function' ? injected.get('configForms') : injected.configForms;
        if (configForms === undefined || configForms === null || typeof configForms.get !== 'function') return;
        const scope = configForms.get(SETTINGS_ENTRY_ID);
        if (scope === undefined || scope === null) return;
        const model = new SettingsFormModel(scope, [
          settingsNumberField('modelContextLimit'),
          settingsBooleanField('autoFold'),
          settingsNumberField('nudgeMinContextLimitPct'),
          settingsNumberField('nudgeMaxContextLimitPct'),
          settingsNumberField('nudgeEmergencyThresholdPct'),
          settingsNumberField('maxOverflowRetries'),
        ]);
        const store = model.bind(() => {
          const snapshot = { ...model.shell() };
          for (const name of SETTINGS_INPUTS) snapshot[name] = model.field(name);
          return snapshot;
        });
        injected.effect(() => () => model.dispose(), 'dsh-native-billion-context: settings model');
        injected.effect(() => injected.slots.inject('plugins.row.config', () => injected.slots.register({
          name: 'plugins.row.config',
          key: SETTINGS_ROW_KEY,
          locale: SETTINGS_NS,
          inject: () => ({ hooks: { billionContextSettings: store }, ...model.actions() }),
        }, BillionContextSettings)), 'dsh-native-billion-context: row config');
      });
    }

    function InlineCompaction(props) {
      const { node, t, readSummary, getEventSource } = props;
      const data = node.data || {};
      const summarySeq = data.kind === 'compaction' ? (data.summaryEventSeq ?? null) : null;
      const [open, setOpen] = React.useState(false);
      const [texts, setTexts] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [loading, setLoading] = React.useState(false);
      const controller = React.useRef(null);

      const [eventWindow, groupOpenRef] = useEventWindow(getEventSource);
      const group = React.useMemo(() => {
        if (summarySeq === null || eventWindow === undefined || eventWindow === null) return undefined;
        const entries = eventWindow.entries;
        if (!Array.isArray(entries)) return undefined;
        return compactionGroups(entries).get(summarySeq);
      }, [eventWindow, summarySeq]);
      groupOpenRef.current = group !== undefined && group.open;

      React.useEffect(() => {
        if (controller.current !== null) {
          controller.current.abort();
          controller.current = null;
        }
        setOpen(false);
        setTexts(null);
        setError(null);
        setLoading(false);
      }, [summarySeq]);

      React.useEffect(() => () => {
        if (controller.current !== null) controller.current.abort();
      }, []);

      const labels = React.useMemo(() => markdownLabels(t), [t]);
      const icon = React.createElement(IconContextInjectionOutlineRegular, { size: 14 });

      if (data.kind === 'compaction-progress') {
        const title = t('message.compaction.commandTitle');
        const state = data.status === 'running'
          ? t('message.compaction.running')
          : data.status === 'interrupted' ? t('message.taskStopped') : (data.error ?? t('command.done'));
        return React.createElement(DisclosureRow, {
          icon,
          title,
          open: false,
          expandable: false,
          onToggle: () => {},
          collapsedContent: React.createElement(React.Fragment, null,
            React.createElement('span', { style: sepStyle, 'aria-hidden': 'true' }),
            React.createElement('span', { style: summaryStyle }, state)),
        });
      }

      // One compress call that lands several blocks renders one row at the
      // last block's position; the earlier markers stay hidden.
      if (group !== undefined && group.lastSeq !== summarySeq) return null;

      const entries = group !== undefined
        ? group.entries
        : [{ seq: summarySeq, event: undefined, items: data.shadowedItemCount, tokens: data.shadowedTokenCount }];
      const items = group !== undefined && group.items !== null ? group.items : data.shadowedItemCount;
      const tokens = group !== undefined && group.tokens !== null ? group.tokens : data.shadowedTokenCount;
      const available = summarySeq !== null && typeof readSummary === 'function';
      const baseSummary = items !== null && items !== undefined && tokens !== null && tokens !== undefined
        ? t('message.compaction.completed', { items, tokens })
        : t('message.compaction.landed');
      const headerMeta = (() => {
        if (entries.length !== 1) return '';
        const item = entries[0];
        const ledger = item && item.ledger;
        if (!ledger) return '';
        const bits = [];
        if (ledger.kernelBlockId) bits.push(ledger.kernelBlockId);
        if (ledger.topic) bits.push(ledger.topic);
        if (item.range) bits.push(item.range);
        if (ledger.tier !== undefined && ledger.tier > 1) bits.push(`T${ledger.tier}`);
        if (Array.isArray(ledger.parentBlockIds) && ledger.parentBlockIds.length > 0) {
          bits.push(`(${ledger.parentBlockIds.length} blocks)`);
        }
        return bits.length > 0 ? ` · ${bits.join(' · ')}` : '';
      })();
      const summary = `${baseSummary}${headerMeta}`;

      const toggle = () => {
        if (!available) return;
        if (open) {
          setOpen(false);
          return;
        }
        setOpen(true);
        if (texts !== null || loading) return;
        const known = new Map();
        for (const item of entries) {
          if (item.event === undefined) continue;
          const value = summaryText(item.event);
          if (value !== undefined) known.set(item.seq, value);
        }
        if (entries.every(item => known.has(item.seq))) {
          setTexts(entries.map(item => ({ seq: item.seq, text: known.get(item.seq) })));
          setError(null);
          return;
        }
        setLoading(true);
        const abort = new AbortController();
        controller.current = abort;
        Promise.all(entries.map((item) => {
          if (known.has(item.seq)) {
            return Promise.resolve({ seq: item.seq, ok: true, text: known.get(item.seq) });
          }
          if (typeof readSummary !== 'function') {
            return Promise.resolve({ seq: item.seq, ok: false, reason: 'readFailed' });
          }
          return Promise.resolve()
            .then(() => readSummary(item.seq, abort.signal))
            .then(result => ({ seq: item.seq, ...(result || { ok: false, reason: 'readFailed' }) }))
            .catch(cause => ({ seq: item.seq, ok: false, cause }));
        })).then((results) => {
          if (abort.signal.aborted) return;
          const failed = results.find(result => !result.ok);
          if (failed !== undefined) {
            if (failed.cause !== undefined) {
              setError(failed.cause instanceof Error ? failed.cause.message : String(failed.cause));
            } else {
              setError(t(failed.reason === 'notFound'
                ? 'message.compaction.notFound'
                : 'message.compaction.readFailed'));
            }
            return;
          }
          setTexts(results.map(result => ({ seq: result.seq, text: result.text })));
          setError(null);
        }).finally(() => {
          if (controller.current === abort) {
            controller.current = null;
            setLoading(false);
          }
        });
      };

      const body = open
        ? React.createElement('div', { style: bodyStyle, 'data-compaction-body': 'inline' },
          loading && texts === null
            ? React.createElement('pre', {
                role: 'status',
                style: bodyTextStyle,
                'data-compaction-preview': 'loading',
              }, t('message.compaction.running'))
            : error !== null
              ? React.createElement('pre', {
                  role: 'alert',
                  style: bodyTextStyle,
                  'data-compaction-preview': 'error',
                }, error)
              : texts !== null
                ? React.createElement('div', {
                    'data-compaction-summary': 'inline',
                    'data-compaction-blocks': texts.length,
                  },
                  texts.map((item, index) => {
                    const entryMeta = entries.find((entry) => entry.seq === item.seq);
                    const metaLine = formatLedgerMetaLine(entryMeta);
                    const parsed = parseLegacyNested(item.text);
                    return React.createElement(React.Fragment, { key: item.seq },
                      index > 0
                        ? React.createElement('div', {
                            key: 'separator',
                            'data-compaction-separator': 'inline',
                            style: {
                              height: '1px',
                              margin: '8px 0',
                              background: 'var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.08))',
                            },
                          })
                        : null,
                      metaLine !== undefined
                        ? React.createElement('div', {
                            'data-compaction-meta': 'inline',
                            style: {
                              fontSize: '11px',
                              opacity: 0.72,
                              marginBottom: '6px',
                              fontFamily: 'var(--dsw-font-mono, monospace)',
                            },
                          }, metaLine)
                        : null,
                      parsed.outer.length > 0
                        ? React.createElement(MarkdownText, {
                            text: parsed.outer,
                            labels,
                            variant: 'compact',
                            omitHtml: true,
                          })
                        : null,
                      parsed.nested.length > 0
                        ? React.createElement('details', {
                            'data-compaction-legacy-nested': String(parsed.nested.length),
                            style: { marginTop: '6px', fontSize: '12px', opacity: 0.8 },
                          },
                          React.createElement('summary', { style: { cursor: 'pointer' } },
                            `Nested legacy checkpoint (${parsed.nested.length})`),
                          parsed.nested.map((chunk, nestedIdx) => React.createElement(MarkdownText, {
                            key: nestedIdx,
                            text: chunk,
                            labels,
                            variant: 'compact',
                            omitHtml: true,
                          })))
                        : null
                    );
                  }))
                : null)
        : null;

      return React.createElement(DisclosureRow, {
        icon,
        title: t('message.compaction'),
        open,
        expandable: available,
        expandOnRowClick: true,
        keepContentWhenOpen: true,
        onToggle: toggle,
        collapsedContent: React.createElement(React.Fragment, null,
          React.createElement('span', { style: sepStyle, 'aria-hidden': 'true' }),
          React.createElement('span', { style: summaryStyle }, summary)),
      }, body);
    }

    function apply(ctx) {
      if (ctx.locale !== undefined && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(SETTINGS_NS, SETTINGS_COPY), 'dsh-native-billion-context: settings locale');
      }
      const settingsT = ctx.locale !== undefined && typeof ctx.locale.bind === 'function'
        ? ctx.locale.bind(SETTINGS_NS)
        : (key) => (SETTINGS_COPY.en[key] ?? key);
      registerSettings(ctx, settingsT);

      ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        key: KEY,
        priority: PRIORITY,
        locale: 'chat',
        inject: (sessionId) => ({
          getEventSource: () => (typeof ctx.sessions?.binding === 'function'
            ? ctx.sessions.binding(sessionId)?.eventSource
            : undefined),
          readSummary: async (summarySeq, signal) => {
            const child = ctx.sessions.subagentAddress(sessionId);
            const address = child === undefined
              ? { kind: 'session', sessionId }
              : { kind: 'subagent', ...child };
            let result;
            try {
              result = await ctx.remote.session.events({ address, throughSeq: summarySeq, maxMessages: 1 }, signal);
            } catch {
              return { ok: false, reason: 'readFailed' };
            }
            if (!result || !result.ok) return { ok: false, reason: 'readFailed' };
            const event = result.value.records.find((entry) => entry.event.seq === summarySeq)?.event;
            const text = event === undefined ? undefined : summaryText(event);
            if (text === undefined) return { ok: false, reason: 'notFound' };
            return { ok: true, text };
          },
        }),
      }, InlineCompaction));
    }

    exports.inject = ['slots', 'sessions', 'locale', 'remote', 'remote.session'];
    exports.apply = apply;
    exports.__test = { summaryText, displayMarkdown, emphasizeFixedLabels, markdownLabels, compactionGroups, batchIdOfSummary, ledgerOfSummary, parseLegacyNested, formatLedgerMetaLine, settingsBooleanField };
    return module.exports;
  },
});
