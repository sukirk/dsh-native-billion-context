import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_PROMPTS, renderSystemPrompt } from '../src/prompts.ts'

test('model-visible prompts are content-neutral and only name the four remaining tools', () => {
  const system = renderSystemPrompt()
  const all = [
    system,
    DEFAULT_PROMPTS.nudge.tier,
    DEFAULT_PROMPTS.rangeTable.footer,
    ...Object.values(DEFAULT_PROMPTS.tools),
  ].join('\n')
  for (const forbidden of [
    'HIGH_SIGNAL_LINE',
    'PR/Issue',
    'chapter/task',
    'counting/enumeration',
    'static KV',
    '1.76x',
    'acp_status',
    'acp_retrieve',
    'acp_rule',
    'absorb',
    'acp_retire',
    'acp_restore',
    'acp_rewrite',
    'acp_cache',
    'acp_read_original_image',
    't0-fastpath',
    'closedloop',
  ]) {
    assert.ok(!all.includes(forbidden), `prompt mentions ${forbidden}`)
  }
  assert.match(DEFAULT_PROMPTS.tools.compress, /facts/)
  assert.match(DEFAULT_PROMPTS.tools.compress, /preview: true/)
  assert.match(system, /preview: true/)
  assert.match(DEFAULT_PROMPTS.rangeTable.footer, /facts/)
  assert.doesNotMatch(system, /path:line|identifier, code|named entity/i)
  assert.doesNotMatch(all, /\bm\d+\b/, 'model-facing prompts use surface seqs, never kernel m refs')
  assert.match(system, /seq 132/)
})
