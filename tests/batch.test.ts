import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeAcpBlockLedger, encodeAcpBlockLedger } from '../src/block-ledger.ts'

test('block ledger round-trips the compress batch id', () => {
  const encoded = encodeAcpBlockLedger({ tier: 1, topic: 'batch', batchId: 'call-123' })
  assert.deepEqual(decodeAcpBlockLedger(encoded), { tier: 1, topic: 'batch', batchId: 'call-123' })
})

test('block ledger without a batch id stays backward compatible', () => {
  const encoded = encodeAcpBlockLedger({ tier: 1 })
  assert.deepEqual(decodeAcpBlockLedger(encoded), { tier: 1 })
  assert.deepEqual(decodeAcpBlockLedger(encodeAcpBlockLedger({})), {})
})
