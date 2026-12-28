import test from 'node:test'
import assert from 'node:assert/strict'
import { SUMMARY_FRAME_PREFIX, withSummaryFramePrefix } from '../src/messages.ts'
import { AcpPluginConfigSchema, resolveAcpConfig } from '../src/index.ts'
import { kernelConfigFor } from '../src/config.ts'

test('every checkpoint is wrapped in the host summary tags', () => {
  const framed = withSummaryFramePrefix('body')
  assert.ok(framed.startsWith('<compacted-summary>\n'))
  assert.ok(framed.endsWith('\n</compacted-summary>'))
  assert.ok(framed.includes(SUMMARY_FRAME_PREFIX))
  assert.equal(withSummaryFramePrefix(framed), framed)
})

test('engine-written emergency summaries get tags but not the model provenance claim', () => {
  const framed = withSummaryFramePrefix('[engine-written summary — context-overflow emergency compaction]')
  assert.ok(framed.startsWith('<compacted-summary>\n'))
  assert.ok(!framed.includes(SUMMARY_FRAME_PREFIX))
})

test('inverted nudge thresholds are rejected', () => {
  assert.throws(() => resolveAcpConfig({ nudgeMinContextLimitPct: 0.9, nudgeMaxContextLimitPct: 0.5 }))
})

test('kernel config carries the nudge band and limit', () => {
  const config = kernelConfigFor({
    modelContextLimit: 200_000,
    nudgeMinContextLimitPct: 0.42,
    nudgeMaxContextLimitPct: 0.62,
    nudgeEmergencyThresholdPct: 0.8,
  })
  assert.equal(config.nudge.minContextLimitPct, 0.42)
  assert.equal(config.nudge.maxContextLimitPct, 0.62)
  assert.equal(config.nudge.emergencyThresholdPct, 0.8)
})

test('autoFold is on by default and can be turned off', () => {
  assert.equal(resolveAcpConfig({}).autoFold, true)
  assert.equal(resolveAcpConfig({ autoFold: false }).autoFold, false)
})

test('the default config is the fixed 128k + autoFold budget', () => {
  const config = resolveAcpConfig({})
  assert.equal(config.modelContextLimit, 128_000)
  assert.equal(config.autoFold, true)
  assert.equal(config.nudgeMinContextLimitPct, 0.45)
  assert.equal(config.nudgeMaxContextLimitPct, 0.75)
  assert.equal(config.nudgeEmergencyThresholdPct, 0.95)
})

test('modelContextLimit 0 opts into live-route auto-detection', () => {
  assert.equal(resolveAcpConfig({ modelContextLimit: 0 }).modelContextLimit, 0)
})

test('plugin config schema exposes live-editable defaults', () => {
  const parsed = AcpPluginConfigSchema({}) as unknown as Record<string, { get(): unknown }>
  assert.equal(parsed.modelContextLimit.get(), 128_000)
  assert.equal(parsed.autoFold.get(), true)
  assert.equal(parsed.nudgeMinContextLimitPct.get(), 0.45)
  assert.equal(parsed.nudgeMaxContextLimitPct.get(), 0.75)
  assert.equal(parsed.nudgeEmergencyThresholdPct.get(), 0.95)
  assert.equal(parsed.maxOverflowRetries.get(), 1)
})

test('volatile config updates are read live without reconstructing the engine', async () => {
  const write = Symbol.for('cosmokit.volatile.write')
  let value = 128_000
  const ref = {
    get: () => value,
    [write]: (next: number) => { value = next },
  }
  const source = { modelContextLimit: ref } as unknown as Record<string, never>
  assert.equal(resolveAcpConfig(source as never).modelContextLimit, 128_000)
  ref[write](64_000)
  assert.equal(resolveAcpConfig(source as never).modelContextLimit, 64_000)
})
