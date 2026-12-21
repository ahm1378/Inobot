import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeQrMatrix } from '../web/qr.mjs'

test('mobile install QR has two readable copies of the L / mask 0 format', () => {
  const grid = encodeQrMatrix('https://app.inobot.example/')
  const n = grid.length
  assert.equal(n, 25)
  // Read most significant bit first, skipping the timing row and column.
  const topLeft = [
    ...[0, 1, 2, 3, 4, 5, 7, 8].map(x => grid[8][x]),
    ...[7, 5, 4, 3, 2, 1, 0].map(y => grid[y][8]),
  ]
  const other = [
    ...grid.slice(-7).reverse().map(row => row[8]),
    ...grid[8].slice(-8),
  ]
  assert.equal(topLeft.join(''), '111011111000100')
  assert.deepEqual(other, topLeft)
  assert.equal(grid[n - 8][8], 1)
})

test('QR capacity uses encoded bytes and never silently truncates a destination', () => {
  for (const [bytes, size] of [[32, 25], [33, 29], [53, 29], [54, 33], [78, 33]]) {
    assert.equal(encodeQrMatrix('x'.repeat(bytes)).length, size)
  }
  assert.throws(() => encodeQrMatrix('x'.repeat(79)), RangeError)
  // UTF-8 needs an extra ECI header and two bytes per letter here.
  assert.equal(encodeQrMatrix('م'.repeat(15) + 'x').length, 25)
  assert.equal(encodeQrMatrix('م'.repeat(16)).length, 29)
  assert.throws(() => encodeQrMatrix('م'.repeat(39)), RangeError)
})
