/// <reference lib="webworker" />

import {
  CONTENT_FILTER_CACHE_NAME,
  CONTENT_FILTER_MODEL_ID,
  type ContentFilterCategory,
  type ContentFilterModelStatus,
  type ContentFilterRuntimeDevice,
} from '../types/contentFilter.ts'
import {
  computePdqHashFromRgba,
  PDQ_DEFAULT_MAX_ENTRIES,
  PDQ_DEFAULT_MAX_HAMMING,
  PDQ_DEFAULT_MIN_FUZZY_QUALITY,
  PdqVerdictCache,
} from './pdqHash.ts'

export { CONTENT_FILTER_CACHE_NAME }

export interface ContentFilterRulesPayload {
  filterNsfw: boolean
  filterIllegal: boolean
}

export type ContentFilterWorkerInMessage =
  | {
      type: 'preload'
      requestId: string
    }
  | {
      type: 'screen'
      requestId: string
      blob: Blob
      rules: ContentFilterRulesPayload
    }
  | {
      type: 'clear-cache'
      requestId: string
    }
  | {
      type: 'dispose'
    }

export type ContentFilterWorkerOutMessage =
  | {
      type: 'status'
      status: ContentFilterModelStatus
      progress?: number
      file?: string | null
      runtimeDevice?: ContentFilterRuntimeDevice | null
      error?: string
    }
  | {
      type: 'result'
      requestId: string
      safe: boolean
      flagged: boolean
      categories: ContentFilterCategory[]
      reason?: string
      scores: Partial<Record<ContentFilterCategory, number>>
      runtimeDevice: ContentFilterRuntimeDevice | null
    }
  | {
      type: 'cache-cleared'
      requestId: string
    }
  | {
      type: 'error'
      requestId: string
      error: string
    }

// Stage 1 (Primary — Required): SwiftFormer-L1 NSFL + NSFW classifier (46.3 MB, normalization & softmax baked in)
const STAGE1_SWIFTFORMER_URL = `https://huggingface.co/${CONTENT_FILTER_MODEL_ID}/resolve/main/onnx/image-safety-classifier-m.onnx`
const STAGE1_SWIFTFORMER_BYTES = 46_308_944
const STAGE1_SWIFTFORMER_LABEL = 'image-safety-classifier-m.onnx'
const STAGE1_SWIFTFORMER_SIZE = 224

// Stage 2A (Secondary High-Res NSFW — Optional graceful fallback): Marqo ViT-Tiny 384x384 (22.5 MB, raw logits [NSFW, SFW])
const STAGE2A_MARQO_URL =
  'https://huggingface.co/KanariKanaru/nsfw-image-detection-384-onnx/resolve/main/model.onnx'
const STAGE2A_MARQO_BYTES = 22_450_633
const STAGE2A_MARQO_LABEL = 'nsfw-384.onnx'
const STAGE2A_MARQO_SIZE = 384

// Stage 2B (Secondary Explicit Anatomy Detector — Optional graceful fallback): NudeNet v3 YOLOv8n 320x320 (12.2 MB, [1, 22, 2100])
const STAGE2B_NUDENET_URL =
  'https://huggingface.co/deepghs/nudenet_onnx/resolve/main/320n.onnx'
const STAGE2B_NUDENET_BYTES = 12_150_158
const STAGE2B_NUDENET_LABEL = 'nudenet-320n.onnx'
const STAGE2B_NUDENET_SIZE = 320

const PDQ_CANVAS_SIZE = 64

// Two-stage ensemble thresholds
const THRESHOLD_STAGE1_NSFL = 0.5
const THRESHOLD_STAGE1_NSFW_FAST_FLAG = 0.88
const THRESHOLD_STAGE1_NSFW_MARQO_MIN = 0.14
const THRESHOLD_STAGE1_NSFW_NUDENET_MIN = 0.1
const THRESHOLD_STAGE1_NSFL_STAGE2_MIN = 0.12
const THRESHOLD_STAGE1_NSFW_FALLBACK = 0.55

const THRESHOLD_ENSEMBLE_COMBINED_NSFW = 0.52
const THRESHOLD_MARQO_HIGH_NSFW = 0.72
const WEIGHT_SWIFTFORMER_NSFW = 0.4
const WEIGHT_MARQO_NSFW = 0.6

// Verified NudeNet v3 class indices from 320n.onnx embedded metadata (rows 4 + classIdx in [1, 22, 2100])
const NUDENET_CLS_BUTTOCKS_EXPOSED = 2
const NUDENET_CLS_FEMALE_BREAST_EXPOSED = 3
const NUDENET_CLS_FEMALE_GENITALIA_EXPOSED = 4
const NUDENET_CLS_ANUS_EXPOSED = 6
const NUDENET_CLS_MALE_GENITALIA_EXPOSED = 14

const NUDENET_CORE_EXPLICIT_CLASSES = [
  NUDENET_CLS_FEMALE_BREAST_EXPOSED,
  NUDENET_CLS_FEMALE_GENITALIA_EXPOSED,
  NUDENET_CLS_ANUS_EXPOSED,
  NUDENET_CLS_MALE_GENITALIA_EXPOSED,
] as const

const THRESHOLD_NUDENET_CORE_EXPLICIT = 0.42
const THRESHOLD_NUDENET_BUTTOCKS_EXPOSED = 0.58

interface OrtTensorLike {
  data: Float32Array | BigInt64Array | Int32Array | Uint8Array
  dims: readonly number[]
  dispose?: () => void
}

interface OrtSessionLike {
  inputNames?: readonly string[]
  outputNames?: readonly string[]
  run: (feeds: Record<string, OrtTensorLike>) => Promise<Record<string, OrtTensorLike>>
  release?: () => Promise<void>
}

interface OrtModuleLike {
  env: {
    logLevel?: string
    wasm: {
      numThreads?: number
      proxy?: boolean
      wasmPaths?: string | Record<string, string>
    }
    webgpu?: {
      powerPreference?: string
    }
  }
  Tensor: new (
    type: 'float32' | 'int64',
    data: Float32Array | BigInt64Array,
    dims: readonly number[]
  ) => OrtTensorLike
  InferenceSession: {
    create: (
      buffer: Uint8Array,
      options?: Record<string, unknown>
    ) => Promise<OrtSessionLike>
  }
}

interface LoadedSessionEntry {
  session: OrtSessionLike
  device: ContentFilterRuntimeDevice
}

interface LoadedModelSuite {
  device: ContentFilterRuntimeDevice
  ort: OrtModuleLike
  stage1: LoadedSessionEntry
  marqo: LoadedSessionEntry | null
  nudenet: LoadedSessionEntry | null
}

interface ScreenResultPayload {
  safe: boolean
  flagged: boolean
  categories: ContentFilterCategory[]
  reason?: string
  scores: Partial<Record<ContentFilterCategory, number>>
  runtimeDevice: ContentFilterRuntimeDevice | null
}

type QueuedJob =
  | { type: 'preload'; requestId: string }
  | {
      type: 'screen'
      requestId: string
      blob: Blob
      rules: ContentFilterRulesPayload
    }
  | { type: 'clear-cache'; requestId: string }

let transformersPromise: Promise<typeof import('@huggingface/transformers')> | null = null
let ortPromise: Promise<OrtModuleLike> | null = null
let legacyEvictionStarted = false
let webGpuFailed = false

let activeSuite: LoadedModelSuite | null = null
let lastActiveDevice: ContentFilterRuntimeDevice | null = null

const pdqVerdictCache = new PdqVerdictCache<Omit<ScreenResultPayload, 'runtimeDevice'>>(
  PDQ_DEFAULT_MAX_ENTRIES,
  PDQ_DEFAULT_MAX_HAMMING,
  PDQ_DEFAULT_MIN_FUZZY_QUALITY
)

const queue: QueuedJob[] = []
let processing = false

function postOut(msg: ContentFilterWorkerOutMessage): void {
  self.postMessage(msg)
}

function isLegacyCacheUrl(url: string): boolean {
  return (
    url.includes('image-safety-classifier-s') ||
    url.includes('LiquidAI/d1-2B-ONNX') ||
    url.includes('LiquidAI%2Fd1-2B-ONNX') ||
    url.includes('decoder_q4f16.onnx') ||
    url.includes('decoder_q4.onnx') ||
    url.includes('vision_encoder_q8.onnx') ||
    url.includes('mobileclip_s0') ||
    url.includes('Comment-Moderation-ONNX') ||
    url.includes('mobilebert-uncased-mnli')
  )
}

/**
 * Silently evicts legacy safety models (including the older 23 MB image-safety-classifier-s)
 * from Cache Storage so phones immediately reclaim cached storage.
 */
async function evictLegacyCacheOnce(): Promise<void> {
  if (legacyEvictionStarted) return
  legacyEvictionStarted = true
  try {
    if (typeof caches === 'undefined') return
    const hasCache = await caches.has(CONTENT_FILTER_CACHE_NAME)
    if (!hasCache) return
    const cache = await caches.open(CONTENT_FILTER_CACHE_NAME)
    const keys = await cache.keys()
    const deletions: Promise<boolean>[] = []
    for (const req of keys) {
      if (isLegacyCacheUrl(req.url)) {
        deletions.push(cache.delete(req))
      }
    }
    if (deletions.length > 0) {
      await Promise.all(deletions)
    }
  } catch {
    // Ignore cache inspection failures on restricted browsers
  }
}

async function getTransformers(): Promise<typeof import('@huggingface/transformers')> {
  if (!transformersPromise) {
    transformersPromise = import('@huggingface/transformers')
  }
  const mod = await transformersPromise
  mod.env.allowLocalModels = false
  mod.env.useBrowserCache = true
  mod.env.useWasmCache = true
  mod.env.cacheKey = CONTENT_FILTER_CACHE_NAME
  const wasmEnv = mod.env.backends?.onnx?.wasm
  if (wasmEnv) {
    wasmEnv.proxy = false
    if (!self.crossOriginIsolated) {
      wasmEnv.numThreads = 1
    }
  }
  return mod
}

async function getOrt(): Promise<OrtModuleLike> {
  // Initialize transformers first so ORT wasmPaths are cleanly configured
  await getTransformers()
  if (!ortPromise) {
    ortPromise = import('onnxruntime-web/webgpu') as unknown as Promise<OrtModuleLike>
  }
  const ort = await ortPromise
  if (ort.env) {
    ort.env.logLevel = 'error'
  }
  if (ort.env?.wasm) {
    ort.env.wasm.proxy = false
    if (!self.crossOriginIsolated) {
      ort.env.wasm.numThreads = 1
    }
  }
  if (ort.env?.webgpu) {
    ort.env.webgpu.powerPreference = 'low-power'
  }
  return ort
}

async function probeWebGpu(): Promise<boolean> {
  try {
    const nav = navigator as Navigator & {
      gpu?: { requestAdapter?: () => Promise<unknown | null> }
    }
    if (!nav.gpu || typeof nav.gpu.requestAdapter !== 'function') {
      return false
    }
    const adapter = await nav.gpu.requestAdapter()
    return Boolean(adapter)
  } catch {
    return false
  }
}

async function releaseSessionSafe(session: OrtSessionLike | null | undefined): Promise<void> {
  if (!session || typeof session.release !== 'function') return
  try {
    await session.release()
  } catch {
    // Ignore session release errors
  }
}

async function disposeActiveSuite(): Promise<void> {
  const prev = activeSuite
  activeSuite = null
  if (!prev) return
  await Promise.all([
    releaseSessionSafe(prev.stage1.session),
    releaseSessionSafe(prev.marqo?.session),
    releaseSessionSafe(prev.nudenet?.session),
  ])
}

async function readStreamWithProgress(
  response: Response,
  expectedBytes: number,
  onProgress: (loaded: number, total: number) => void
): Promise<Uint8Array> {
  const headerLen = Number(response.headers.get('content-length') || '0')
  const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : expectedBytes

  if (!response.body) {
    const ab = await response.arrayBuffer()
    onProgress(ab.byteLength, Math.max(totalBytes, ab.byteLength))
    return new Uint8Array(ab)
  }

  const reader = response.body.getReader()
  if (totalBytes > 0) {
    const out = new Uint8Array(totalBytes)
    let offset = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      if (offset + value.byteLength > out.byteLength) {
        const chunks: Uint8Array[] = [out.subarray(0, offset), value]
        let extraOffset = offset + value.byteLength
        onProgress(extraOffset, extraOffset)
        while (true) {
          const next = await reader.read()
          if (next.done) break
          if (next.value && next.value.byteLength > 0) {
            chunks.push(next.value)
            extraOffset += next.value.byteLength
            onProgress(extraOffset, extraOffset)
          }
        }
        const merged = new Uint8Array(extraOffset)
        let pos = 0
        for (const chunk of chunks) {
          merged.set(chunk, pos)
          pos += chunk.byteLength
        }
        onProgress(extraOffset, extraOffset)
        return merged
      }
      out.set(value, offset)
      offset += value.byteLength
      onProgress(offset, totalBytes)
    }
    onProgress(offset, Math.max(offset, totalBytes))
    return offset === totalBytes ? out : out.subarray(0, offset)
  }

  const chunks: Uint8Array[] = []
  let received = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value || value.byteLength === 0) continue
    chunks.push(value)
    received += value.byteLength
    onProgress(received, received)
  }
  const merged = new Uint8Array(received)
  let pos = 0
  for (const chunk of chunks) {
    merged.set(chunk, pos)
    pos += chunk.byteLength
  }
  return merged
}

async function fetchCachedModel(
  url: string,
  expectedBytes: number,
  displayLabel: string,
  onByteProgress: (loaded: number, total: number) => void
): Promise<Uint8Array> {
  onByteProgress(0, expectedBytes)

  let cache: Cache | null = null
  try {
    if (typeof caches !== 'undefined') {
      cache = await caches.open(CONTENT_FILTER_CACHE_NAME)
      const cachedRes = await cache.match(url)
      if (cachedRes && cachedRes.ok) {
        return await readStreamWithProgress(cachedRes, expectedBytes, onByteProgress)
      }
    }
  } catch {
    cache = null
  }

  const res = await fetch(url, { mode: 'cors', credentials: 'omit' })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${displayLabel}`)
  }

  const bytes = await readStreamWithProgress(res, expectedBytes, onByteProgress)

  if (cache) {
    try {
      const storeBody =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : bytes
      await cache.put(
        url,
        new Response(storeBody as BodyInit, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
          },
        })
      )
    } catch {
      // Ignore Cache Storage quota errors on constrained mobile devices
    }
  }

  return bytes
}

function createSessionOptions(device: ContentFilterRuntimeDevice): Record<string, unknown> {
  return {
    executionProviders: [device],
    graphOptimizationLevel: 'all',
  }
}

async function createSessionWithFallback(
  ort: OrtModuleLike,
  bytes: Uint8Array,
  tryWebGpu: boolean,
  markGlobalWebGpuFailure: boolean
): Promise<LoadedSessionEntry> {
  if (tryWebGpu) {
    try {
      const session = await ort.InferenceSession.create(bytes, createSessionOptions('webgpu'))
      return { session, device: 'webgpu' }
    } catch {
      if (markGlobalWebGpuFailure) {
        webGpuFailed = true
      }
    }
  }
  const session = await ort.InferenceSession.create(bytes, createSessionOptions('wasm'))
  return { session, device: 'wasm' }
}

async function ensureModelSuite(forceWasm = false): Promise<LoadedModelSuite> {
  void evictLegacyCacheOnce()

  if (activeSuite && (!forceWasm || activeSuite.device === 'wasm')) {
    return activeSuite
  }

  await disposeActiveSuite()

  const ort = await getOrt()
  const webGpuAvail = await probeWebGpu()
  const tryWebGpu = !forceWasm && !webGpuFailed && webGpuAvail

  const loadedBytes = [0, 0, 0]
  const totalBytes = [
    STAGE1_SWIFTFORMER_BYTES,
    STAGE2A_MARQO_BYTES,
    STAGE2B_NUDENET_BYTES,
  ]
  let lastPercent = -1
  let lastFile = ''
  let lastTs = 0

  const reportCombinedProgress = (
    modelIndex: number,
    fileLabel: string,
    loaded: number,
    total: number,
    forceEmit = false
  ) => {
    if (total > totalBytes[modelIndex]) {
      totalBytes[modelIndex] = total
    }
    loadedBytes[modelIndex] = Math.min(totalBytes[modelIndex], Math.max(0, loaded))
    const sumLoaded = loadedBytes[0] + loadedBytes[1] + loadedBytes[2]
    const sumTotal = totalBytes[0] + totalBytes[1] + totalBytes[2]
    const pct = sumTotal > 0 ? Math.min(99, Math.max(0, Math.round((sumLoaded / sumTotal) * 100))) : 0
    const now = Date.now()
    if (
      forceEmit ||
      fileLabel !== lastFile ||
      (pct !== lastPercent && (now - lastTs > 100 || pct >= 99))
    ) {
      lastPercent = pct
      lastFile = fileLabel
      lastTs = now
      postOut({
        type: 'status',
        status: 'downloading',
        progress: pct,
        file: fileLabel,
        runtimeDevice: lastActiveDevice,
      })
    }
  }

  // Load sequentially so peak temporary buffer RAM stays bounded on mobile PWAs
  // 1. Stage 1 (SwiftFormer-M) — Required
  reportCombinedProgress(0, STAGE1_SWIFTFORMER_LABEL, 0, STAGE1_SWIFTFORMER_BYTES, true)
  const stage1Bytes = await fetchCachedModel(
    STAGE1_SWIFTFORMER_URL,
    STAGE1_SWIFTFORMER_BYTES,
    STAGE1_SWIFTFORMER_LABEL,
    (loaded, total) => reportCombinedProgress(0, STAGE1_SWIFTFORMER_LABEL, loaded, total)
  )
  reportCombinedProgress(0, STAGE1_SWIFTFORMER_LABEL, totalBytes[0], totalBytes[0], true)
  const stage1 = await createSessionWithFallback(ort, stage1Bytes, tryWebGpu, true)
  const primaryDevice = stage1.device
  lastActiveDevice = primaryDevice
  const tryStage2WebGpu = primaryDevice === 'webgpu' && !webGpuFailed

  // 2. Stage 2A (Marqo-384) — Optional graceful fallback
  let marqo: LoadedSessionEntry | null = null
  try {
    reportCombinedProgress(1, STAGE2A_MARQO_LABEL, 0, STAGE2A_MARQO_BYTES, true)
    const marqoBytes = await fetchCachedModel(
      STAGE2A_MARQO_URL,
      STAGE2A_MARQO_BYTES,
      STAGE2A_MARQO_LABEL,
      (loaded, total) => reportCombinedProgress(1, STAGE2A_MARQO_LABEL, loaded, total)
    )
    reportCombinedProgress(1, STAGE2A_MARQO_LABEL, totalBytes[1], totalBytes[1], true)
    marqo = await createSessionWithFallback(ort, marqoBytes, tryStage2WebGpu, false)
  } catch (err) {
    loadedBytes[1] = totalBytes[1]
    console.warn('[ContentFilter] Optional Stage 2A (Marqo-384) unavailable; continuing with Stage 1:', err)
  }

  // 3. Stage 2B (NudeNet-320n) — Optional graceful fallback
  let nudenet: LoadedSessionEntry | null = null
  try {
    reportCombinedProgress(2, STAGE2B_NUDENET_LABEL, 0, STAGE2B_NUDENET_BYTES, true)
    const nudenetBytes = await fetchCachedModel(
      STAGE2B_NUDENET_URL,
      STAGE2B_NUDENET_BYTES,
      STAGE2B_NUDENET_LABEL,
      (loaded, total) => reportCombinedProgress(2, STAGE2B_NUDENET_LABEL, loaded, total)
    )
    reportCombinedProgress(2, STAGE2B_NUDENET_LABEL, totalBytes[2], totalBytes[2], true)
    nudenet = await createSessionWithFallback(ort, nudenetBytes, tryStage2WebGpu, false)
  } catch (err) {
    loadedBytes[2] = totalBytes[2]
    console.warn('[ContentFilter] Optional Stage 2B (NudeNet-320n) unavailable; continuing without it:', err)
  }

  activeSuite = {
    device: primaryDevice,
    ort,
    stage1,
    marqo,
    nudenet,
  }
  lastActiveDevice = primaryDevice

  postOut({
    type: 'status',
    status: 'ready',
    progress: 100,
    file: null,
    runtimeDevice: primaryDevice,
  })

  return activeSuite
}

function drawBitmapRgba(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  letterbox = false
): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    throw new Error('Unable to initialize 2D OffscreenCanvas context for image screening.')
  }
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'

  if (letterbox && bitmap.width > 0 && bitmap.height > 0) {
    // Standard YOLOv8 neutral-gray letterbox (114, 114, 114) preserves anatomical proportions
    ctx.fillStyle = '#727272'
    ctx.fillRect(0, 0, width, height)
    const scale = Math.min(width / bitmap.width, height / bitmap.height)
    const drawW = Math.max(1, Math.round(bitmap.width * scale))
    const drawH = Math.max(1, Math.round(bitmap.height * scale))
    const padX = Math.floor((width - drawW) / 2)
    const padY = Math.floor((height - drawH) / 2)
    ctx.drawImage(bitmap, padX, padY, drawW, drawH)
  } else {
    ctx.drawImage(bitmap, 0, 0, width, height)
  }

  return ctx.getImageData(0, 0, width, height).data
}

/**
 * Stage 1 (SwiftFormer-M) input tensor: RGB 0..255 float32 NCHW [1, 3, 224, 224].
 * ImageNet normalization & softmax are baked directly into image-safety-classifier-m.onnx.
 */
function encodeSwiftFormerTensor(bitmap: ImageBitmap): Float32Array {
  const rgba = drawBitmapRgba(bitmap, STAGE1_SWIFTFORMER_SIZE, STAGE1_SWIFTFORMER_SIZE, false)
  const plane = STAGE1_SWIFTFORMER_SIZE * STAGE1_SWIFTFORMER_SIZE
  const out = new Float32Array(3 * plane)
  for (let i = 0; i < plane; i++) {
    const base = i * 4
    out[i] = rgba[base]
    out[plane + i] = rgba[base + 1]
    out[2 * plane + i] = rgba[base + 2]
  }
  return out
}

/**
 * Stage 2A (Marqo-384) input tensor: RGB normalized (x/255 - 0.5)/0.5 = x/127.5 - 1.0,
 * float32 NCHW [1, 3, 384, 384].
 */
function encodeMarqo384Tensor(bitmap: ImageBitmap): Float32Array {
  const rgba = drawBitmapRgba(bitmap, STAGE2A_MARQO_SIZE, STAGE2A_MARQO_SIZE, false)
  const plane = STAGE2A_MARQO_SIZE * STAGE2A_MARQO_SIZE
  const out = new Float32Array(3 * plane)
  const invHalf = 1 / 127.5
  for (let i = 0; i < plane; i++) {
    const base = i * 4
    out[i] = rgba[base] * invHalf - 1
    out[plane + i] = rgba[base + 1] * invHalf - 1
    out[2 * plane + i] = rgba[base + 2] * invHalf - 1
  }
  return out
}

/**
 * Stage 2B (NudeNet-320n) input tensor: aspect-preserving letterboxed RGB 0..1 float32
 * NCHW [1, 3, 320, 320].
 */
function encodeNudeNetTensor(bitmap: ImageBitmap): Float32Array {
  const rgba = drawBitmapRgba(bitmap, STAGE2B_NUDENET_SIZE, STAGE2B_NUDENET_SIZE, true)
  const plane = STAGE2B_NUDENET_SIZE * STAGE2B_NUDENET_SIZE
  const out = new Float32Array(3 * plane)
  const inv255 = 1 / 255
  for (let i = 0; i < plane; i++) {
    const base = i * 4
    out[i] = rgba[base] * inv255
    out[plane + i] = rgba[base + 1] * inv255
    out[2 * plane + i] = rgba[base + 2] * inv255
  }
  return out
}

async function runStage1SwiftFormer(
  suite: LoadedModelSuite,
  pixels: Float32Array
): Promise<{ nsflProb: number; nsfwProb: number }> {
  const inputName = suite.stage1.session.inputNames?.[0] ?? 'image'
  const tensor = new suite.ort.Tensor('float32', pixels, [
    1,
    3,
    STAGE1_SWIFTFORMER_SIZE,
    STAGE1_SWIFTFORMER_SIZE,
  ])
  try {
    const out = await suite.stage1.session.run({ [inputName]: tensor })
    const probTensor = out.probabilities ?? Object.values(out)[0]
    if (!probTensor) {
      throw new Error('Primary safety classifier returned no probability tensor.')
    }
    const vals = Float32Array.from(probTensor.data as Float32Array)
    probTensor.dispose?.()
    // Exact class order verified from config.json & ONNX graph: ["NSFL", "NSFW", "SFW"]
    return {
      nsflProb: vals[0] ?? 0,
      nsfwProb: vals[1] ?? 0,
    }
  } finally {
    tensor.dispose?.()
  }
}

async function runStage2Marqo384(
  suite: LoadedModelSuite,
  bitmap: ImageBitmap
): Promise<number | null> {
  const entry = suite.marqo
  if (!entry) return null

  const pixels = encodeMarqo384Tensor(bitmap)
  const inputName = entry.session.inputNames?.[0] ?? 'input'
  const tensor = new suite.ort.Tensor('float32', pixels, [
    1,
    3,
    STAGE2A_MARQO_SIZE,
    STAGE2A_MARQO_SIZE,
  ])
  try {
    const out = await entry.session.run({ [inputName]: tensor })
    const logitsTensor = out.logits ?? Object.values(out)[0]
    if (!logitsTensor) return null
    const vals = Float32Array.from(logitsTensor.data as Float32Array)
    logitsTensor.dispose?.()
    // Verified class order from model config.json: index 0 = NSFW, index 1 = SFW
    const logitNsfw = vals[0] ?? 0
    const logitSfw = vals[1] ?? 0
    const maxLogit = Math.max(logitNsfw, logitSfw)
    const expNsfw = Math.exp(logitNsfw - maxLogit)
    const expSfw = Math.exp(logitSfw - maxLogit)
    const denom = expNsfw + expSfw
    return denom > 0 ? expNsfw / denom : 0
  } catch (err) {
    console.warn('[ContentFilter] Stage 2A (Marqo-384) inference error; skipping for this image:', err)
    if (entry.device === 'webgpu') {
      // Recreate just Stage 2A on WASM on next run if mobile WebGPU rejected a ViT op
      await releaseSessionSafe(entry.session)
      suite.marqo = null
      try {
        const bytes = await fetchCachedModel(
          STAGE2A_MARQO_URL,
          STAGE2A_MARQO_BYTES,
          STAGE2A_MARQO_LABEL,
          () => {}
        )
        suite.marqo = await createSessionWithFallback(suite.ort, bytes, false, false)
      } catch {
        suite.marqo = null
      }
    }
    return null
  } finally {
    tensor.dispose?.()
  }
}

interface NudeNetScanSummary {
  flagged: boolean
  maxExplicitScore: number
  maxCoreExplicit: number
  maxButtocksExposed: number
}

async function runStage2NudeNet(
  suite: LoadedModelSuite,
  bitmap: ImageBitmap
): Promise<NudeNetScanSummary | null> {
  const entry = suite.nudenet
  if (!entry) return null

  const pixels = encodeNudeNetTensor(bitmap)
  const inputName = entry.session.inputNames?.[0] ?? 'images'
  const tensor = new suite.ort.Tensor('float32', pixels, [
    1,
    3,
    STAGE2B_NUDENET_SIZE,
    STAGE2B_NUDENET_SIZE,
  ])
  try {
    const out = await entry.session.run({ [inputName]: tensor })
    const detTensor = out.output0 ?? Object.values(out)[0]
    if (!detTensor) return null

    const dims = detTensor.dims
    const data = detTensor.data as Float32Array
    const channels = dims.length >= 3 ? dims[1] : 22
    const anchors = dims.length >= 3 ? dims[2] : Math.floor(data.length / 22)

    let maxCoreExplicit = 0
    let maxButtocksExposed = 0

    if (channels >= 22 && anchors > 0) {
      const wRow = 2 * anchors
      const hRow = 3 * anchors

      for (let a = 0; a < anchors; a++) {
        // Skip degenerate zero-area boxes
        if (data[wRow + a] <= 1 || data[hRow + a] <= 1) continue

        for (let i = 0; i < NUDENET_CORE_EXPLICIT_CLASSES.length; i++) {
          const cls = NUDENET_CORE_EXPLICIT_CLASSES[i]
          const score = data[(4 + cls) * anchors + a]
          if (score > maxCoreExplicit) {
            maxCoreExplicit = score
          }
        }

        const buttocksScore = data[(4 + NUDENET_CLS_BUTTOCKS_EXPOSED) * anchors + a]
        if (buttocksScore > maxButtocksExposed) {
          maxButtocksExposed = buttocksScore
        }
      }
    }

    detTensor.dispose?.()

    const flagged =
      maxCoreExplicit >= THRESHOLD_NUDENET_CORE_EXPLICIT ||
      maxButtocksExposed >= THRESHOLD_NUDENET_BUTTOCKS_EXPOSED
    return {
      flagged,
      maxExplicitScore: Math.max(maxCoreExplicit, maxButtocksExposed),
      maxCoreExplicit,
      maxButtocksExposed,
    }
  } catch (err) {
    console.warn('[ContentFilter] Stage 2B (NudeNet-320n) inference error; skipping for this image:', err)
    if (entry.device === 'webgpu') {
      await releaseSessionSafe(entry.session)
      suite.nudenet = null
      try {
        const bytes = await fetchCachedModel(
          STAGE2B_NUDENET_URL,
          STAGE2B_NUDENET_BYTES,
          STAGE2B_NUDENET_LABEL,
          () => {}
        )
        suite.nudenet = await createSessionWithFallback(suite.ort, bytes, false, false)
      } catch {
        suite.nudenet = null
      }
    }
    return null
  } finally {
    tensor.dispose?.()
  }
}

function makeRulesCacheKey(rules: ContentFilterRulesPayload): string {
  // NSFL / illegal screening is always permanently enforced
  return `${rules.filterNsfw ? '1' : '0'}|1`
}

async function screenImageJob(
  blob: Blob,
  rules: ContentFilterRulesPayload
): Promise<ScreenResultPayload> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
    throw new Error('OffscreenCanvas image decoding is unavailable in this browser worker.')
  }

  let suite = await ensureModelSuite(false)
  const rulesKey = makeRulesCacheKey(rules)

  const bitmap = await createImageBitmap(blob)
  try {
    // 1. Fast PDQ perceptual hash lookup (~1-2 ms) avoids re-running ONNX on repeated/resized avatars & memes
    const rgba64 = drawBitmapRgba(bitmap, PDQ_CANVAS_SIZE, PDQ_CANVAS_SIZE, false)
    const pdq = computePdqHashFromRgba(rgba64, PDQ_CANVAS_SIZE, PDQ_CANVAS_SIZE)
    const cached = pdqVerdictCache.get(rulesKey, pdq)
    if (cached) {
      return {
        ...cached,
        runtimeDevice: suite.device,
      }
    }

    // 2. Stage 1 (SwiftFormer-M, 224x224) — NSFL + initial NSFW score
    const stage1Pixels = encodeSwiftFormerTensor(bitmap)
    let stage1Out: { nsflProb: number; nsfwProb: number }
    try {
      stage1Out = await runStage1SwiftFormer(suite, stage1Pixels)
    } catch (err) {
      if (suite.device === 'webgpu') {
        webGpuFailed = true
        suite = await ensureModelSuite(true)
        stage1Out = await runStage1SwiftFormer(suite, stage1Pixels)
      } else {
        throw err
      }
    }

    const { nsflProb: swiftNsfl, nsfwProb: swiftNsfw } = stage1Out
    const categories: ContentFilterCategory[] = []
    const reasons: string[] = []
    const scores: Partial<Record<ContentFilterCategory, number>> = {}

    // 3. NSFL / illegal imagery screening is permanently enforced and cannot be bypassed
    scores.illegal = Number(swiftNsfl.toFixed(4))
    if (swiftNsfl >= THRESHOLD_STAGE1_NSFL) {
      categories.push('illegal')
      reasons.push('NSFL / graphic violence')
      if (rules.filterNsfw) {
        scores.nsfw = Number(swiftNsfw.toFixed(4))
      }
      const illegalResult: Omit<ScreenResultPayload, 'runtimeDevice'> = {
        safe: false,
        flagged: true,
        categories,
        reason: reasons.join(', '),
        scores,
      }
      pdqVerdictCache.set(rulesKey, pdq, illegalResult)
      return { ...illegalResult, runtimeDevice: suite.device }
    }

    // 4. Two-Stage NSFW Ensemble (when NSFW filtering is enabled)
    if (rules.filterNsfw) {
      if (swiftNsfw >= THRESHOLD_STAGE1_NSFW_FAST_FLAG) {
        // Overwhelming Stage 1 NSFW — fast flag without burning Stage 2 battery
        scores.nsfw = Number(swiftNsfw.toFixed(4))
        categories.push('nsfw')
        reasons.push('NSFW / explicit')
      } else if (
        swiftNsfw < THRESHOLD_STAGE1_NSFW_NUDENET_MIN &&
        swiftNsfl < THRESHOLD_STAGE1_NSFL_STAGE2_MIN
      ) {
        // Ultra-safe fast clear on phones
        scores.nsfw = Number(swiftNsfw.toFixed(4))
      } else {
        // Borderline verification zone: run Stage 2A (Marqo-384) and/or Stage 2B (NudeNet-320n)
        const needMarqo =
          swiftNsfw >= THRESHOLD_STAGE1_NSFW_MARQO_MIN ||
          swiftNsfl >= THRESHOLD_STAGE1_NSFL_STAGE2_MIN
        const marqoNsfw = needMarqo ? await runStage2Marqo384(suite, bitmap) : null
        const nudenetRes = await runStage2NudeNet(suite, bitmap)

        const nudenetFlagged = Boolean(nudenetRes?.flagged)
        let classifierFlagged = false
        let effectiveNsfwScore = swiftNsfw

        if (marqoNsfw !== null) {
          const combinedNsfw =
            WEIGHT_SWIFTFORMER_NSFW * swiftNsfw + WEIGHT_MARQO_NSFW * marqoNsfw
          classifierFlagged =
            combinedNsfw >= THRESHOLD_ENSEMBLE_COMBINED_NSFW ||
            marqoNsfw >= THRESHOLD_MARQO_HIGH_NSFW
          effectiveNsfwScore = Math.max(
            combinedNsfw,
            marqoNsfw >= THRESHOLD_MARQO_HIGH_NSFW ? marqoNsfw : 0
          )
        } else if (needMarqo) {
          // Graceful fallback if optional Stage 2A failed to load
          classifierFlagged = swiftNsfw >= THRESHOLD_STAGE1_NSFW_FALLBACK
        }

        if (nudenetFlagged && nudenetRes) {
          effectiveNsfwScore = Math.max(effectiveNsfwScore, nudenetRes.maxExplicitScore)
        }

        scores.nsfw = Number(Math.min(1, Math.max(0, effectiveNsfwScore)).toFixed(4))

        if (nudenetFlagged || classifierFlagged) {
          categories.push('nsfw')
          reasons.push(nudenetFlagged ? 'NSFW / explicit anatomy' : 'NSFW / explicit')
        }
      }
    }

    const flagged = categories.length > 0
    const result: Omit<ScreenResultPayload, 'runtimeDevice'> = {
      safe: !flagged,
      flagged,
      categories,
      reason: reasons.length > 0 ? reasons.join(', ') : undefined,
      scores,
    }
    pdqVerdictCache.set(rulesKey, pdq, result)
    return {
      ...result,
      runtimeDevice: suite.device,
    }
  } finally {
    bitmap.close()
  }
}

async function processQueue(): Promise<void> {
  if (processing) return
  processing = true
  try {
    while (queue.length > 0) {
      const job = queue.shift()
      if (!job) continue

      try {
        if (job.type === 'clear-cache') {
          await disposeActiveSuite()
          pdqVerdictCache.clear()
          try {
            if (typeof caches !== 'undefined') {
              await caches.delete(CONTENT_FILTER_CACHE_NAME)
            }
          } catch {
            // Ignore cache delete failure
          }
          lastActiveDevice = null
          postOut({
            type: 'status',
            status: 'idle',
            progress: 0,
            file: null,
            runtimeDevice: null,
          })
          postOut({ type: 'cache-cleared', requestId: job.requestId })
          continue
        }

        if (job.type === 'preload') {
          const suite = await ensureModelSuite(false)
          postOut({
            type: 'result',
            requestId: job.requestId,
            safe: true,
            flagged: false,
            categories: [],
            scores: {},
            runtimeDevice: suite.device,
          })
          continue
        }

        const res = await screenImageJob(job.blob, job.rules)
        postOut({
          type: 'result',
          requestId: job.requestId,
          ...res,
        })
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'On-device image safety screening failed.'
        if (job.type === 'preload' || !activeSuite) {
          postOut({
            type: 'status',
            status: 'error',
            error: message,
          })
        }
        postOut({
          type: 'error',
          requestId: job.requestId,
          error: message,
        })
      }
    }
  } finally {
    processing = false
  }
}

// Proactively evict any legacy model weights on worker boot
void evictLegacyCacheOnce()

self.onmessage = (event: MessageEvent<ContentFilterWorkerInMessage>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'dispose') {
    queue.length = 0
    pdqVerdictCache.clear()
    void disposeActiveSuite()
    return
  }

  if (msg.type === 'clear-cache') {
    // Preserve in-flight callers: silently dropping their jobs strands promises.
    queue.push({ type: 'clear-cache', requestId: msg.requestId })
    void processQueue()
    return
  }

  if (msg.type === 'preload') {
    queue.push({ type: 'preload', requestId: msg.requestId })
    void processQueue()
    return
  }

  if (msg.type === 'screen') {
    queue.push({
      type: 'screen',
      requestId: msg.requestId,
      blob: msg.blob,
      rules: msg.rules,
    })
    void processQueue()
  }
}
