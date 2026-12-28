import test from 'node:test'
import assert from 'node:assert/strict'
import { compressParameters, composeSummaryWithFacts, makeTools, validateContentItems } from '../src/tools.ts'

test('compress schema requires non-empty facts alongside summary', () => {
  const props = compressParameters.content.items.properties
  assert.equal(props.summary.type, 'string')
  assert.equal(props.summary.required, true)
  assert.equal(props.facts.type, 'string')
  assert.equal(props.facts.required, true)
  assert.doesNotMatch(String(props.facts.description), /path:line|UUID|error string|named entity/i)
})

test('validateContentItems rejects missing or blank facts', () => {
  assert.throws(
    () => validateContentItems([{ startSeq: 1, endSeq: 2, summary: 'A'.repeat(60) }]),
    /missing required property "content\[0\]\.facts"/,
  )
  assert.throws(
    () => validateContentItems([{ startSeq: 1, endSeq: 2, summary: 'A'.repeat(60), facts: '   \n  ' }]),
    /missing required property "content\[0\]\.facts"/,
  )
  assert.doesNotThrow(() => {
    validateContentItems([{ startSeq: 1, endSeq: 2, summary: 'A'.repeat(60), facts: 'none' }])
  })
})

test('composeSummaryWithFacts appends a canonical trailing FACTS: section', () => {
  assert.equal(
    composeSummaryWithFacts('Summary body.', 'first line\nsecond line'),
    'Summary body.\n\nFACTS:\nfirst line\nsecond line',
  )
  assert.equal(
    composeSummaryWithFacts('Summary body.\n', 'none'),
    'Summary body.\n\nFACTS:\nnone',
  )
  assert.equal(
    composeSummaryWithFacts('Summary body.', 'FACTS: none'),
    'Summary body.\n\nFACTS:\nnone',
  )
  assert.equal(
    composeSummaryWithFacts('Summary body.\nFACTS:\nexisting', 'ignored'),
    'Summary body.\nFACTS:\nexisting',
  )
  // Last-resort normalization: the engine never persists an unmarked summary,
  // even if a legacy caller bypassed the schema/validator without facts.
  assert.equal(
    composeSummaryWithFacts('Summary body.'),
    'Summary body.\n\nFACTS:\nnone',
  )
  assert.equal(
    composeSummaryWithFacts('Summary body.', '   '),
    'Summary body.\n\nFACTS:\nnone',
  )
})

test('makeTools exposes only the four model-facing tools', () => {
  const names = makeTools({} as never).map((tool) => tool.name).sort()
  assert.deepEqual(names, ['compress', 'decompress', 'grep_context', 'search_context'])
})
