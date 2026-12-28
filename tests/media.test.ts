import test from 'node:test'
import assert from 'node:assert/strict'
import { prefixSummaryBlocks } from '../src/region.ts'
import { mediaBlocksOfEvent } from '../src/messages.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

const image = {
  type: 'image' as const,
  attachment: { attachmentId: 'att-1', mediaType: 'image/png' as const, bytes: 68, width: 1, height: 1, name: 'pixel.png' },
}
const file = {
  type: 'file' as const,
  attachment: { attachmentId: 'att-2', mediaType: 'text/plain' as const, bytes: 3, name: 'notes.txt' },
}

test('prefixSummaryBlocks frames the first text block and keeps media blocks byte-identical', () => {
  const framed = prefixSummaryBlocks([{ type: 'text', text: 'summary body' }, image, file] as unknown as ContentBlock[])
  assert.equal(framed.length, 3)
  assert.ok(framed[0]?.type === 'text' && framed[0].text.startsWith('<compacted-summary>'))
  assert.deepEqual(framed[1], image)
  assert.deepEqual(framed[2], file)
})

test('mediaBlocksOfEvent finds image and file blocks in a user message', () => {
  const event = {
    type: 'user/message' as const,
    seq: 7,
    time: 0,
    data: { role: 'user', content: [{ type: 'text', text: 'look' }, image, file] as unknown as ContentBlock[] },
  }
  const blocks = mediaBlocksOfEvent(event as never)
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], image)
  assert.deepEqual(blocks[1], file)
})
