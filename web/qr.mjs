// Minimal ISO/IEC 18004 Byte-mode QR Matrix generator (Versions 2..4, ECC Level L)
// Zero external dependencies, 100% local SVG rendering (CSP-safe).

const VERSIONS = [
  null,
  null,
  { v: 2, size: 25, dataBytes: 34, ecBytes: 10, align: [6, 18] },
  { v: 3, size: 29, dataBytes: 55, ecBytes: 15, align: [6, 22] },
  { v: 4, size: 33, dataBytes: 80, ecBytes: 20, align: [6, 26] },
]

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
}

function gfMul(a, b) {
  return a && b ? EXP[LOG[a] + LOG[b]] : 0
}

function rsGenerator(degree) {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

function bchFormatBits(ecLevel, mask) {
  const data = (ecLevel << 3) | mask
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

export function encodeQrMatrix(text) {
  const payload = new TextEncoder().encode(text)
  // Byte mode uses a 12-bit header. Non-ASCII text also needs UTF-8 ECI (12 bits).
  const utf8 = payload.some(b => b >= 128)
  const headerBits = utf8 ? 24 : 12
  const spec = VERSIONS.find(s => s && payload.length * 8 + headerBits <= s.dataBytes * 8)
  if (!spec) throw new RangeError('QR payload exceeds version 4-L capacity')
  const { size, dataBytes, ecBytes, align } = spec

  const bits = []
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  if (utf8) {
    pushBits(0b0111, 4) // ECI
    pushBits(26, 8) // UTF-8
  }
  pushBits(0b0100, 4) // Byte mode
  pushBits(payload.length, 8)
  for (const b of payload) pushBits(b, 8)
  const maxBits = dataBytes * 8
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(dataBytes)
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]
    codewords[i] = byte
  }
  const pads = [0xec, 0x11]
  for (let i = bits.length / 8, p = 0; i < dataBytes; i++, p ^= 1) codewords[i] = pads[p]

  const ec = rsEncode(codewords, ecBytes)
  const allBits = []
  for (const b of codewords) pushBitsTo(allBits, b, 8)
  for (const b of ec) pushBitsTo(allBits, b, 8)

  const grid = Array.from({ length: size }, () => new Int8Array(size))
  const reserved = Array.from({ length: size }, () => new Uint8Array(size))

  const setModule = (r, c, val) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return
    grid[r][c] = val ? 1 : 0
    reserved[r][c] = 1
  }

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setModule(top + dr, left + dc, inBox && (onRing || inCore))
      }
    }
  }

  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  for (const r of align) {
    for (const c of align) {
      if (reserved[r][c]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setModule(r + dr, c + dc, dark)
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    if (!reserved[6][i]) setModule(6, i, i % 2 === 0)
    if (!reserved[i][6]) setModule(i, 6, i % 2 === 0)
  }

  // Reserve format info modules + dark module
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) reserved[8][i] = 1
    if (!reserved[i][8]) reserved[i][8] = 1
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1
    reserved[size - 1 - i][8] = 1
  }
  setModule(size - 8, 8, 1)

  // Zigzag upward/downward placement with mask 0: (r + c) % 2 === 0
  let bitIdx = 0
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx
        if (reserved[r][c]) continue
        const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0
        const masked = (r + c) % 2 === 0 ? bit ^ 1 : bit
        grid[r][c] = masked
      }
    }
    upward = !upward
  }

  // Format bits: ECC Level L = 0b01, Mask = 0 (ISO/IEC 18004 Fig. 25, bit 0 = LSB, bit 14 = MSB)
  const fmt = bchFormatBits(0b01, 0)
  const fmtCopy1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> i) & 1
    const [x, y] = fmtCopy1[i]
    grid[y][x] = bit
    if (i < 8) grid[8][size - 1 - i] = bit
    else grid[size - 15 + i][8] = bit
  }

  return grid
}

function pushBitsTo(out, val, len) {
  for (let i = len - 1; i >= 0; i--) out.push((val >> i) & 1)
}
