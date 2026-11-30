/**
 * Pure TypeScript 256-bit PDQ-style 2D-DCT perceptual image hash + LRU verdict cache.
 *
 * Pipeline:
 * 1. Convert RGBA pixels to Rec.601 luma and resample cleanly to 64x64.
 * 2. Apply a 2-pass separable Jarosz box blur (tent filter) on 64x64 luma.
 * 3. Compute the 16x16 low-frequency AC 2D DCT-II (modes 1..16, omitting DC mode 0).
 * 4. Compute PDQ gradient quality (0..100) and threshold 256 DCT coefficients at their median.
 */

const PDQ_DIM = 64
const PDQ_DCT_DIM = 16
const PDQ_HASH_BITS = PDQ_DCT_DIM * PDQ_DCT_DIM // 256
const PDQ_HASH_BYTES = PDQ_HASH_BITS / 8 // 32

export const PDQ_DEFAULT_MAX_ENTRIES = 500
export const PDQ_DEFAULT_MAX_HAMMING = 24
export const PDQ_DEFAULT_MIN_FUZZY_QUALITY = 40

export interface PdqHashResult {
  /** 64-char lowercase hexadecimal representation of the 256-bit perceptual hash */
  hashHex: string
  /** 32-byte raw packed bit vector */
  bytes: Uint8Array
  /** Gradient quality score in [0, 100]; low values indicate flat/blank/minimal-detail images */
  quality: number
}

// Precomputed 16x64 DCT-II cosine matrix for AC frequencies k = 1..16
const DCT_COS_TABLE = new Float32Array(PDQ_DCT_DIM * PDQ_DIM)
{
  const scale = Math.sqrt(2 / PDQ_DIM)
  for (let k = 0; k < PDQ_DCT_DIM; k++) {
    const freq = k + 1 // Skip DC term (freq 0) so exposure/brightness shifts do not alter hash
    const rowOffset = k * PDQ_DIM
    for (let x = 0; x < PDQ_DIM; x++) {
      DCT_COS_TABLE[rowOffset + x] =
        Math.cos(((2 * x + 1) * freq * Math.PI) / (2 * PDQ_DIM)) * scale
    }
  }
}

// Precomputed 8-bit popcount lookup table for fast Hamming distance calculation
const POPCOUNT_LUT = new Uint8Array(256)
for (let i = 0; i < 256; i++) {
  let n = i
  let count = 0
  while (n !== 0) {
    n &= n - 1
    count += 1
  }
  POPCOUNT_LUT[i] = count
}

const HEX_CHARS = '0123456789abcdef'

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f]
  }
  return out
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 102) return code - 87
  if (code >= 65 && code <= 70) return code - 55
  return -1
}

/**
 * Resamples an arbitrary RGBA buffer into a 64x64 Rec.601 luma buffer.
 * Uses direct 1:1 conversion when already 64x64, area-box averaging when downsampling,
 * and bilinear interpolation when upsampling small images.
 */
function rgbaToLuma64(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): Float32Array {
  const out = new Float32Array(PDQ_DIM * PDQ_DIM)
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return out
  }

  if (width === PDQ_DIM && height === PDQ_DIM) {
    const total = PDQ_DIM * PDQ_DIM
    for (let i = 0; i < total; i++) {
      const p = i * 4
      out[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]
    }
    return out
  }

  if (width >= PDQ_DIM && height >= PDQ_DIM) {
    // Area-box downsample for clean anti-aliased luma
    for (let dy = 0; dy < PDQ_DIM; dy++) {
      const y0 = Math.floor((dy * height) / PDQ_DIM)
      const y1 = Math.max(y0 + 1, Math.floor(((dy + 1) * height) / PDQ_DIM))
      const rowOffset = dy * PDQ_DIM
      for (let dx = 0; dx < PDQ_DIM; dx++) {
        const x0 = Math.floor((dx * width) / PDQ_DIM)
        const x1 = Math.max(x0 + 1, Math.floor(((dx + 1) * width) / PDQ_DIM))
        let sum = 0
        let count = 0
        for (let sy = y0; sy < y1; sy++) {
          const syOff = sy * width
          for (let sx = x0; sx < x1; sx++) {
            const p = (syOff + sx) * 4
            sum += 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]
            count += 1
          }
        }
        out[rowOffset + dx] = count > 0 ? sum / count : 0
      }
    }
    return out
  }

  // Bilinear resample for small or mixed-dimension images
  const lumaAt = (x: number, y: number): number => {
    const cx = Math.max(0, Math.min(width - 1, x))
    const cy = Math.max(0, Math.min(height - 1, y))
    const p = (cy * width + cx) * 4
    return 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]
  }

  for (let dy = 0; dy < PDQ_DIM; dy++) {
    const fy = ((dy + 0.5) * height) / PDQ_DIM - 0.5
    const y0 = Math.floor(fy)
    const y1 = y0 + 1
    const wy = Math.max(0, Math.min(1, fy - y0))
    const rowOffset = dy * PDQ_DIM
    for (let dx = 0; dx < PDQ_DIM; dx++) {
      const fx = ((dx + 0.5) * width) / PDQ_DIM - 0.5
      const x0 = Math.floor(fx)
      const x1 = x0 + 1
      const wx = Math.max(0, Math.min(1, fx - x0))
      const top = lumaAt(x0, y0) * (1 - wx) + lumaAt(x1, y0) * wx
      const bot = lumaAt(x0, y1) * (1 - wx) + lumaAt(x1, y1) * wx
      out[rowOffset + dx] = top * (1 - wy) + bot * wy
    }
  }

  return out
}

/**
 * Separable 2-pass Jarosz box blur (radius = 1 -> smooth 3x3 tent filter) on a 64x64 buffer.
 */
function jaroszBlur64(src: Float32Array): Float32Array {
  let current = src
  let scratch = new Float32Array(PDQ_DIM * PDQ_DIM)

  for (let pass = 0; pass < 2; pass++) {
    // Horizontal 3-tap box pass
    for (let y = 0; y < PDQ_DIM; y++) {
      const row = y * PDQ_DIM
      scratch[row] = (current[row] + current[row + 1]) * 0.5
      for (let x = 1; x < PDQ_DIM - 1; x++) {
        scratch[row + x] = (current[row + x - 1] + current[row + x] + current[row + x + 1]) / 3
      }
      scratch[row + PDQ_DIM - 1] =
        (current[row + PDQ_DIM - 2] + current[row + PDQ_DIM - 1]) * 0.5
    }

    // Vertical 3-tap box pass
    const out = pass === 0 ? new Float32Array(PDQ_DIM * PDQ_DIM) : current
    for (let x = 0; x < PDQ_DIM; x++) {
      out[x] = (scratch[x] + scratch[PDQ_DIM + x]) * 0.5
      for (let y = 1; y < PDQ_DIM - 1; y++) {
        out[y * PDQ_DIM + x] =
          (scratch[(y - 1) * PDQ_DIM + x] +
            scratch[y * PDQ_DIM + x] +
            scratch[(y + 1) * PDQ_DIM + x]) /
          3
      }
      out[(PDQ_DIM - 1) * PDQ_DIM + x] =
        (scratch[(PDQ_DIM - 2) * PDQ_DIM + x] + scratch[(PDQ_DIM - 1) * PDQ_DIM + x]) * 0.5
    }

    current = out
    scratch = pass === 0 ? scratch : new Float32Array(0)
  }

  return current
}

/**
 * Computes the 16x16 low-frequency AC 2D DCT-II of a 64x64 luma matrix.
 */
function computeDct16x16(luma64: Float32Array): Float32Array {
  // Horizontal pass: 64 rows x 16 horizontal frequencies
  const temp = new Float32Array(PDQ_DIM * PDQ_DCT_DIM)
  for (let y = 0; y < PDQ_DIM; y++) {
    const srcRow = y * PDQ_DIM
    const dstRow = y * PDQ_DCT_DIM
    for (let u = 0; u < PDQ_DCT_DIM; u++) {
      const cosRow = u * PDQ_DIM
      let sum = 0
      for (let x = 0; x < PDQ_DIM; x++) {
        sum += luma64[srcRow + x] * DCT_COS_TABLE[cosRow + x]
      }
      temp[dstRow + u] = sum
    }
  }

  // Vertical pass: 16 vertical frequencies x 16 horizontal frequencies
  const dct = new Float32Array(PDQ_HASH_BITS)
  for (let v = 0; v < PDQ_DCT_DIM; v++) {
    const cosRow = v * PDQ_DIM
    const dstRow = v * PDQ_DCT_DIM
    for (let u = 0; u < PDQ_DCT_DIM; u++) {
      let sum = 0
      for (let y = 0; y < PDQ_DIM; y++) {
        sum += temp[y * PDQ_DCT_DIM + u] * DCT_COS_TABLE[cosRow + y]
      }
      dct[dstRow + u] = sum
    }
  }

  return dct
}

/**
 * Computes PDQ gradient quality in [0, 100] from the 16x16 DCT grid.
 * Flat / solid-color / near-blank images yield quality near 0; detailed images yield 50..100.
 */
function computePdqQuality(dct: Float32Array): number {
  let gradientSum = 0
  for (let r = 0; r < PDQ_DCT_DIM; r++) {
    const row = r * PDQ_DCT_DIM
    for (let c = 0; c < PDQ_DCT_DIM - 1; c++) {
      gradientSum += Math.abs(dct[row + c] - dct[row + c + 1])
    }
  }
  for (let r = 0; r < PDQ_DCT_DIM - 1; r++) {
    const row = r * PDQ_DCT_DIM
    const nextRow = (r + 1) * PDQ_DCT_DIM
    for (let c = 0; c < PDQ_DCT_DIM; c++) {
      gradientSum += Math.abs(dct[row + c] - dct[nextRow + c])
    }
  }
  const scaled = Math.trunc(gradientSum / 90)
  return Math.max(0, Math.min(100, scaled))
}

/**
 * Computes a 256-bit PDQ perceptual hash + quality score from an RGBA pixel buffer.
 */
export function computePdqHashFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): PdqHashResult {
  const luma64 = rgbaToLuma64(rgba, width, height)
  const blurred = jaroszBlur64(luma64)
  const dct = computeDct16x16(blurred)
  const quality = computePdqQuality(dct)

  // Median of 256 coefficients
  const sorted = Float32Array.from(dct).sort()
  const median = (sorted[127] + sorted[128]) * 0.5

  const bytes = new Uint8Array(PDQ_HASH_BYTES)
  for (let i = 0; i < PDQ_HASH_BITS; i++) {
    if (dct[i] > median) {
      bytes[i >>> 3] |= 1 << (7 - (i & 7))
    }
  }

  return {
    hashHex: bytesToHex(bytes),
    bytes,
    quality,
  }
}

/**
 * Computes Hamming distance (0..256) between two 32-byte PDQ hashes using an 8-bit popcount LUT.
 */
export function hammingDistanceBytes(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== PDQ_HASH_BYTES || b.length !== PDQ_HASH_BYTES) {
    return PDQ_HASH_BITS
  }
  let dist = 0
  for (let i = 0; i < PDQ_HASH_BYTES; i++) {
    dist += POPCOUNT_LUT[a[i] ^ b[i]]
  }
  return dist
}

/**
 * Computes Hamming distance (0..256) between two 64-character hex PDQ hashes.
 * Returns 256 if either input is not a valid 64-char hex string.
 */
export function hammingDistanceHex(a: string, b: string): number {
  if (a.length !== 64 || b.length !== 64) {
    return PDQ_HASH_BITS
  }
  let dist = 0
  for (let i = 0; i < 64; i += 2) {
    const aHi = hexNibble(a.charCodeAt(i))
    const aLo = hexNibble(a.charCodeAt(i + 1))
    const bHi = hexNibble(b.charCodeAt(i))
    const bLo = hexNibble(b.charCodeAt(i + 1))
    if (aHi < 0 || aLo < 0 || bHi < 0 || bLo < 0) {
      return PDQ_HASH_BITS
    }
    const byteA = (aHi << 4) | aLo
    const byteB = (bHi << 4) | bLo
    dist += POPCOUNT_LUT[byteA ^ byteB]
  }
  return dist
}

interface PdqCacheEntry<T> {
  rulesKey: string
  hashHex: string
  bytes: Uint8Array
  quality: number
  value: T
}

/**
 * Bounded LRU verdict cache indexed by rules fingerprint + 256-bit PDQ perceptual hash.
 * Supports O(1) exact hash hits at any quality and Hamming-distance <= 24 fuzzy hits
 * when both cached and query hashes meet the quality >= 40 threshold.
 */
export class PdqVerdictCache<T> {
  private readonly maxEntries: number
  private readonly maxHamming: number
  private readonly minFuzzyQuality: number
  private readonly entries = new Map<string, PdqCacheEntry<T>>()

  constructor(
    maxEntries = PDQ_DEFAULT_MAX_ENTRIES,
    maxHamming = PDQ_DEFAULT_MAX_HAMMING,
    minFuzzyQuality = PDQ_DEFAULT_MIN_FUZZY_QUALITY
  ) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries))
    this.maxHamming = Math.max(0, Math.min(PDQ_HASH_BITS, Math.trunc(maxHamming)))
    this.minFuzzyQuality = Math.max(0, Math.min(100, Math.trunc(minFuzzyQuality)))
  }

  get size(): number {
    return this.entries.size
  }

  private compositeKey(rulesKey: string, hashHex: string): string {
    return `${rulesKey}:${hashHex}`
  }

  private touch(key: string, entry: PdqCacheEntry<T>): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  get(rulesKey: string, hash: PdqHashResult): T | null {
    const exactKey = this.compositeKey(rulesKey, hash.hashHex)
    const exact = this.entries.get(exactKey)
    if (exact) {
      this.touch(exactKey, exact)
      return exact.value
    }

    if (hash.quality < this.minFuzzyQuality || this.maxHamming <= 0) {
      return null
    }

    let bestKey: string | null = null
    let bestEntry: PdqCacheEntry<T> | null = null
    let bestDist = this.maxHamming + 1

    for (const [key, entry] of this.entries) {
      if (entry.rulesKey !== rulesKey) continue
      if (entry.quality < this.minFuzzyQuality) continue
      const dist = hammingDistanceBytes(entry.bytes, hash.bytes)
      if (dist <= this.maxHamming && dist < bestDist) {
        bestDist = dist
        bestKey = key
        bestEntry = entry
        if (dist === 0) break
      }
    }

    if (bestKey && bestEntry) {
      this.touch(bestKey, bestEntry)
      return bestEntry.value
    }

    return null
  }

  set(rulesKey: string, hash: PdqHashResult, value: T): void {
    const key = this.compositeKey(rulesKey, hash.hashHex)
    const entry: PdqCacheEntry<T> = {
      rulesKey,
      hashHex: hash.hashHex,
      bytes: Uint8Array.from(hash.bytes),
      quality: hash.quality,
      value,
    }
    this.entries.delete(key)
    this.entries.set(key, entry)

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
