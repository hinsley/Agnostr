import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CONTENT_FILTER_CACHE_NAME,
  CONTENT_FILTER_MODEL_ID,
  CONTENT_FILTER_MODEL_LABEL,
  DEFAULT_CONTENT_FILTER_SETTINGS,
  type ContentFilterEngine,
  type ContentFilterModelStatus,
  type ContentFilterRuntimeDevice,
  type ContentFilterSettings,
  type ContentFilterVerdict,
  type PreloadModelOptions,
  type ScreenContentOptions,
  type ScreenImageAttachmentOptions,
} from '../types/contentFilter.ts'
import type { ImageAttachment, ToastLevel } from '../types/protocol.ts'
import { downloadAndVerifyMediaBlob } from '../lib/blossom.ts'
import { ContentFilterWorkerClient } from '../lib/contentFilterWorkerClient.ts'
import type {
  ContentFilterRulesPayload,
  ContentFilterWorkerInMessage,
  ContentFilterWorkerOutMessage,
} from '../lib/contentFilter.worker.ts'
import {
  clearFilterVerdictsStorage,
  loadContentFilterSettings,
  loadFilterVerdicts,
  saveContentFilterSettings,
  saveFilterVerdicts,
} from '../lib/storage.ts'

const MAX_FLAGGED_REVEAL_BLOBS = 24
const MAX_IN_MEMORY_VERDICTS = 450
const MAX_SAFE_OBJECT_URLS = 400
const MAX_PINNED_SAFE_URLS = 12
const MAX_EXTERNAL_IMAGE_BYTES = 16 * 1024 * 1024
const EXTERNAL_IMAGE_FETCH_TIMEOUT_MS = 20_000

export interface UseContentFilterOptions {
  ownPubkeys: Set<string>
  trustedSet: Set<string>
  blockedSet: Set<string>
  pushToast?: (level: ToastLevel, title: string, detail?: string) => void
}

function detectWebGpuSupport(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { gpu?: { requestAdapter?: unknown } }
  return Boolean(nav.gpu && typeof nav.gpu.requestAdapter === 'function')
}

function computeRulesFingerprint(settings: ContentFilterSettings): string {
  return ['v2', settings.filterNsfw ? '1' : '0', '1'].join('|')
}

function hasAnyActiveRule(): boolean {
  return true
}

function shouldAutoPreloadModel(): boolean {
  return true
}

function sanitizeMediaScope(scope: unknown): ContentFilterSettings['mediaScope'] {
  return scope === 'all' || scope === 'untrusted'
    ? scope
    : DEFAULT_CONTENT_FILTER_SETTINGS.mediaScope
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

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, '')
  const out = new Uint8Array(Math.floor(clean.length / 2))
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0
  }
  return out
}

function toStrictArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

async function decryptBlobWithHexKey(
  blob: Blob,
  decryptKeyHex: string,
  ivHex: string,
  mime: string
): Promise<Blob> {
  const cipherBytes = new Uint8Array(await blob.arrayBuffer())
  const keyBytes = hexToBytes(decryptKeyHex)
  const ivBytes = hexToBytes(ivHex)
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toStrictArrayBuffer(keyBytes),
    { name: 'AES-GCM' },
    false,
    ['decrypt']
  )
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toStrictArrayBuffer(ivBytes) },
    cryptoKey,
    toStrictArrayBuffer(cipherBytes)
  )
  return new Blob([plainBuf], { type: mime || 'image/webp' })
}

function parseSafeHttpsImageUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol.toLowerCase() !== 'https:') return null
    if (!parsed.hostname) return null
    return parsed.toString()
  } catch {
    return null
  }
}

function detectRasterImageMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 4) return null
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  // GIF: GIF8
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  // AVIF / HEIF: ....ftyp
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return 'image/avif'
  }
  // ICO: 00 00 01 00
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon'
  }
  return null
}

async function fetchExternalImageBlob(safeHttpsUrl: string): Promise<Blob> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => {
    controller.abort()
  }, EXTERNAL_IMAGE_FETCH_TIMEOUT_MS)

  try {
    const res = await fetch(safeHttpsUrl, {
      mode: 'cors',
      credentials: 'omit',
      signal: controller.signal,
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }

    const declaredLength = Number.parseInt(res.headers.get('content-length') ?? '', 10)
    if (Number.isFinite(declaredLength) && declaredLength > MAX_EXTERNAL_IMAGE_BYTES) {
      throw new Error('Image exceeds 16 MB safety limit.')
    }

    const rawMime = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (rawMime === 'image/svg+xml') {
      throw new Error('SVG images are not supported for safety screening.')
    }
    if (
      rawMime &&
      !rawMime.startsWith('image/') &&
      rawMime !== 'application/octet-stream' &&
      rawMime !== 'binary/octet-stream'
    ) {
      throw new Error('URL did not return image bytes.')
    }

    let bytes: Uint8Array
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          total += value.byteLength
          if (total > MAX_EXTERNAL_IMAGE_BYTES) {
            await reader.cancel().catch(() => {})
            throw new Error('Image exceeds 16 MB safety limit.')
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
    } else {
      const rawBlob = await res.blob()
      if (rawBlob.size > MAX_EXTERNAL_IMAGE_BYTES) {
        throw new Error('Image exceeds 16 MB safety limit.')
      }
      bytes = new Uint8Array(await rawBlob.arrayBuffer())
    }

    if (bytes.byteLength === 0) {
      throw new Error('Empty image response.')
    }

    const detectedMime = detectRasterImageMimeFromBytes(bytes)
    const isDeclaredRasterImage = rawMime.startsWith('image/') && rawMime !== 'image/svg+xml'
    if (!isDeclaredRasterImage && !detectedMime) {
      throw new Error('Response bytes are not a supported raster image.')
    }

    const finalMime = detectedMime ?? (isDeclaredRasterImage ? rawMime : 'image/jpeg')
    return new Blob([toStrictArrayBuffer(bytes)], { type: finalMime })
  } finally {
    clearTimeout(timeoutId)
  }
}

export function useContentFilter(opts: UseContentFilterOptions): ContentFilterEngine {
  const { ownPubkeys, trustedSet, blockedSet, pushToast } = opts

  const [settings, setSettings] = useState<ContentFilterSettings>(() =>
    loadContentFilterSettings()
  )
  const initialFingerprint = useMemo(
    () => computeRulesFingerprint(loadContentFilterSettings()),
    []
  )
  const [verdicts, setVerdicts] = useState<Record<string, ContentFilterVerdict>>(() =>
    loadFilterVerdicts(initialFingerprint)
  )
  const [modelStatus, setModelStatus] = useState<ContentFilterModelStatus>('idle')
  const [downloadProgress, setDownloadProgress] = useState<number>(0)
  const [downloadFile, setDownloadFile] = useState<string | null>(null)
  const [runtimeDevice, setRuntimeDevice] = useState<ContentFilterRuntimeDevice | null>(null)
  const [modelError, setModelError] = useState<string | null>(null)
  const [safeUrlVersion, setSafeUrlVersion] = useState<number>(0)

  const webGpuSupported = useMemo(() => detectWebGpuSupport(), [])

  const settingsRef = useRef<ContentFilterSettings>(settings)
  const rulesFingerprintRef = useRef<string>(computeRulesFingerprint(settings))
  const verdictsRef = useRef<Record<string, ContentFilterVerdict>>(verdicts)
  const modelStatusRef = useRef<ContentFilterModelStatus>(modelStatus)
  const ownPubkeysRef = useRef<Set<string>>(ownPubkeys)
  const trustedSetRef = useRef<Set<string>>(trustedSet)
  const blockedSetRef = useRef<Set<string>>(blockedSet)
  const pushToastRef = useRef(pushToast)

  const workerClientRef = useRef<ContentFilterWorkerClient | null>(null)
  const inflightScreenRef = useRef<Map<string, Promise<ContentFilterVerdict>>>(new Map())
  const inflightPreloadRef = useRef<Promise<boolean> | null>(null)
  const skipNextAutoLoadRef = useRef<boolean>(false)
  const cancelInFlightRef = useRef<boolean>(false)
  const reqSeqRef = useRef<number>(0)

  const safeObjectUrlsRef = useRef<Map<string, string>>(new Map())
  const pinnedSafeKeysRef = useRef<Set<string>>(new Set())
  const revealedFlaggedUrlsRef = useRef<Map<string, string>>(new Map())
  const flaggedBlobsRef = useRef<Map<string, Blob>>(new Map())
  const keysBySenderRef = useRef<Map<string, Set<string>>>(new Map())

  useLayoutEffect(() => {
    settingsRef.current = settings
  }, [settings])

  useLayoutEffect(() => {
    verdictsRef.current = verdicts
  }, [verdicts])

  useLayoutEffect(() => {
    modelStatusRef.current = modelStatus
  }, [modelStatus])

  useLayoutEffect(() => {
    ownPubkeysRef.current = ownPubkeys
  }, [ownPubkeys])

  useLayoutEffect(() => {
    trustedSetRef.current = trustedSet
  }, [trustedSet])

  useLayoutEffect(() => {
    blockedSetRef.current = blockedSet
  }, [blockedSet])

  useLayoutEffect(() => {
    pushToastRef.current = pushToast
  }, [pushToast])

  const revokeAllObjectUrls = useCallback(() => {
    for (const url of safeObjectUrlsRef.current.values()) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Ignore revoke failure
      }
    }
    safeObjectUrlsRef.current.clear()
    pinnedSafeKeysRef.current.clear()

    for (const url of revealedFlaggedUrlsRef.current.values()) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Ignore revoke failure
      }
    }
    revealedFlaggedUrlsRef.current.clear()
    flaggedBlobsRef.current.clear()
    keysBySenderRef.current.clear()
    setSafeUrlVersion((v) => v + 1)
  }, [])

  const trackSenderKey = useCallback((senderPubkey: string, cacheKey: string) => {
    const pk = senderPubkey.toLowerCase()
    let set = keysBySenderRef.current.get(pk)
    if (!set) {
      set = new Set()
      keysBySenderRef.current.set(pk, set)
    }
    set.add(cacheKey)
  }, [])

  const pinSafeKey = useCallback((cacheKey: string) => {
    const pinned = pinnedSafeKeysRef.current
    if (pinned.has(cacheKey)) {
      pinned.delete(cacheKey)
    }
    pinned.add(cacheKey)
    while (pinned.size > MAX_PINNED_SAFE_URLS) {
      const oldestPinned = pinned.values().next().value
      if (!oldestPinned) break
      pinned.delete(oldestPinned)
    }
  }, [])

  const storeSafeObjectUrl = useCallback(
    (cacheKey: string, blob: Blob, senderPubkey?: string, pinSafeUrl = false): string => {
      if (pinSafeUrl) {
        pinSafeKey(cacheKey)
      }
      const existing = safeObjectUrlsRef.current.get(cacheKey)
      if (existing) {
        // Refresh LRU recency
        safeObjectUrlsRef.current.delete(cacheKey)
        safeObjectUrlsRef.current.set(cacheKey, existing)
        return existing
      }
      const url = URL.createObjectURL(blob)
      safeObjectUrlsRef.current.set(cacheKey, url)
      if (senderPubkey) trackSenderKey(senderPubkey, cacheKey)
      while (safeObjectUrlsRef.current.size > MAX_SAFE_OBJECT_URLS) {
        let evictKey: string | undefined
        for (const candidateKey of safeObjectUrlsRef.current.keys()) {
          if (!pinnedSafeKeysRef.current.has(candidateKey)) {
            evictKey = candidateKey
            break
          }
        }
        if (!evictKey) break
        const oldestUrl = safeObjectUrlsRef.current.get(evictKey)
        safeObjectUrlsRef.current.delete(evictKey)
        if (oldestUrl) {
          try {
            URL.revokeObjectURL(oldestUrl)
          } catch {
            // Ignore revoke failure
          }
        }
      }
      setSafeUrlVersion((v) => v + 1)
      return url
    },
    [pinSafeKey, trackSenderKey]
  )

  const storeFlaggedBlobForReveal = useCallback(
    (cacheKey: string, blob: Blob, senderPubkey?: string) => {
      if (flaggedBlobsRef.current.has(cacheKey)) {
        flaggedBlobsRef.current.delete(cacheKey)
      }
      flaggedBlobsRef.current.set(cacheKey, blob)
      if (senderPubkey) trackSenderKey(senderPubkey, cacheKey)
      while (flaggedBlobsRef.current.size > MAX_FLAGGED_REVEAL_BLOBS) {
        const oldest = flaggedBlobsRef.current.keys().next().value
        if (!oldest) break
        flaggedBlobsRef.current.delete(oldest)
        const evictedUrl = revealedFlaggedUrlsRef.current.get(oldest)
        if (evictedUrl) {
          revealedFlaggedUrlsRef.current.delete(oldest)
          try {
            URL.revokeObjectURL(evictedUrl)
          } catch {
            // Ignore revoke failure
          }
        }
      }
    },
    [trackSenderKey]
  )

  const upsertVerdict = useCallback(
    (cacheKey: string, verdict: ContentFilterVerdict, persist = true) => {
      setVerdicts((prev) => {
        const next: Record<string, ContentFilterVerdict> = { ...prev, [cacheKey]: verdict }
        const keys = Object.keys(next)
        if (keys.length > MAX_IN_MEMORY_VERDICTS) {
          keys.sort((a, b) => (next[a]?.checkedAt ?? 0) - (next[b]?.checkedAt ?? 0))
          for (let i = 0; i < keys.length - MAX_IN_MEMORY_VERDICTS; i++) {
            delete next[keys[i]]
          }
        }
        verdictsRef.current = next
        if (persist && (verdict.status === 'safe' || verdict.status === 'flagged')) {
          saveFilterVerdicts(rulesFingerprintRef.current, next)
        }
        return next
      })
    },
    []
  )

  const postWorkerRequest = useCallback(
    (
      payload: Extract<ContentFilterWorkerInMessage, { requestId: string }>
    ): Promise<ContentFilterWorkerOutMessage> => {
      if (!workerClientRef.current) {
        workerClientRef.current = new ContentFilterWorkerClient(
          () => new Worker(new URL('../lib/contentFilter.worker.ts', import.meta.url), { type: 'module' }),
          (msg) => {
            setModelStatus(msg.status)
            modelStatusRef.current = msg.status
            if (typeof msg.progress === 'number') setDownloadProgress(msg.progress)
            if (msg.file !== undefined) setDownloadFile(msg.file)
            if (msg.runtimeDevice !== undefined) setRuntimeDevice(msg.runtimeDevice)
            if (msg.status === 'error') {
              setModelError(msg.error ?? `Failed to load ${CONTENT_FILTER_MODEL_LABEL}.`)
            } else if (msg.status === 'ready' || msg.status === 'idle') {
              setModelError(null)
            }
          },
          (message) => {
            inflightPreloadRef.current = null
            setModelStatus('error')
            modelStatusRef.current = 'error'
            setDownloadProgress(0)
            setDownloadFile(null)
            setRuntimeDevice(null)
            setModelError(message)
          }
        )
      }
      return workerClientRef.current.request(payload)
    },
    []
  )

  const terminateWorker = useCallback(() => {
    workerClientRef.current?.reset()
    inflightPreloadRef.current = null
    inflightScreenRef.current.clear()
  }, [])

  // Silently reclaim legacy d1-2B / MobileCLIP / text-filter weights cached by older builds
  useEffect(() => {
    if (typeof caches === 'undefined') return
    let cancelled = false
    void (async () => {
      try {
        const hasCache = await caches.has(CONTENT_FILTER_CACHE_NAME)
        if (!hasCache || cancelled) return
        const cache = await caches.open(CONTENT_FILTER_CACHE_NAME)
        const keys = await cache.keys()
        for (const req of keys) {
          if (cancelled) return
          if (isLegacyCacheUrl(req.url)) {
            await cache.delete(req)
          }
        }
      } catch {
        // Ignore storage errors on restricted mobile browsers
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    return () => {
      terminateWorker()
      revokeAllObjectUrls()
    }
  }, [terminateWorker, revokeAllObjectUrls])

  const preloadModel = useCallback(
    async (preloadOpts?: PreloadModelOptions): Promise<boolean> => {
      if (modelStatusRef.current === 'ready') return true
      if (inflightPreloadRef.current) {
        return await inflightPreloadRef.current
      }

      // A failed dynamic import can be cached for the lifetime of a worker.
      // Explicit reload after any model error must start in a new context.
      if (modelStatusRef.current === 'error') terminateWorker()
      const silent = Boolean(preloadOpts?.silent)
      skipNextAutoLoadRef.current = false
      cancelInFlightRef.current = false
      const requestId = `cf-preload-${++reqSeqRef.current}`

      const task = (async (): Promise<boolean> => {
        try {
          const res = await postWorkerRequest({ type: 'preload', requestId })
          if (res.type === 'result') {
            if (!silent) {
              pushToastRef.current?.(
                'success',
                `${CONTENT_FILTER_MODEL_LABEL} ready`,
                `Running locally via ${res.runtimeDevice === 'webgpu' ? 'WebGPU' : 'WASM'}.`
              )
            }
            return true
          }
          return false
        } catch (err) {
          if (cancelInFlightRef.current) {
            return false
          }
          const message =
            err instanceof Error
              ? err.message
              : `Unable to download ${CONTENT_FILTER_MODEL_LABEL}.`
          if (!silent) {
            pushToastRef.current?.('error', 'Content Filter download failed', message)
          }
          return false
        }
      })()

      inflightPreloadRef.current = task
      const result = await task
      if (inflightPreloadRef.current === task) inflightPreloadRef.current = null
      return result
    },
    [postWorkerRequest, terminateWorker]
  )

  const cancelDownload = useCallback(() => {
    skipNextAutoLoadRef.current = true
    cancelInFlightRef.current = true
    terminateWorker()
    setVerdicts((prev) => {
      let changed = false
      const next = { ...prev }
      for (const [key, verdict] of Object.entries(next)) {
        if (verdict.status === 'downloading' || verdict.status === 'scanning') {
          delete next[key]
          changed = true
        }
      }
      if (changed) {
        verdictsRef.current = next
        return next
      }
      return prev
    })
    setModelStatus('idle')
    modelStatusRef.current = 'idle'
    setDownloadProgress(0)
    setDownloadFile(null)
    setRuntimeDevice(null)
    setModelError(null)
    pushToastRef.current?.('info', 'Content filter download cancelled')
  }, [terminateWorker])

  // Auto-load the on-device Safety Suite v2 models on app startup
  useEffect(() => {
    if (!shouldAutoPreloadModel()) return
    if (skipNextAutoLoadRef.current) return
    if (modelStatusRef.current !== 'idle') return
    void preloadModel({ silent: true })
  }, [
    settings,
    preloadModel,
  ])

  const updateSettings = useCallback(
    (patch: Partial<ContentFilterSettings>) => {
      setSettings((prev) => {
        const next: ContentFilterSettings = {
          ...prev,
          ...patch,
          enabled: true,
          filterIllegal: true,
          mediaScope: sanitizeMediaScope(patch.mediaScope ?? prev.mediaScope),
        }
        settingsRef.current = next
        saveContentFilterSettings(next)

        const nextFp = computeRulesFingerprint(next)
        if (nextFp !== rulesFingerprintRef.current) {
          rulesFingerprintRef.current = nextFp
          clearFilterVerdictsStorage()
          verdictsRef.current = {}
          setVerdicts({})
          inflightScreenRef.current.clear()
          revokeAllObjectUrls()
        }
        return next
      })
    },
    [revokeAllObjectUrls]
  )

  const shouldScreenMedia = useCallback((senderPubkey: string, isSelf: boolean): boolean => {
    const cfg = settingsRef.current
    const pk = senderPubkey.toLowerCase()
    if (isSelf || ownPubkeysRef.current.has(pk) || blockedSetRef.current.has(pk)) return false
    if (cfg.mediaScope === 'all') return true
    return !trustedSetRef.current.has(pk)
  }, [])

  const shouldAllowScreenedCallVideo = useCallback(
    (senderPubkey: string, isSelf: boolean): boolean => {
      const cfg = settingsRef.current
      if (!hasAnyActiveRule()) return false
      if (cfg.callVideoMode !== 'screen-untrusted' && cfg.callVideoMode !== 'screen-all') {
        return false
      }
      const pk = senderPubkey.toLowerCase()
      if (isSelf || ownPubkeysRef.current.has(pk) || blockedSetRef.current.has(pk)) return false
      return !trustedSetRef.current.has(pk)
    },
    []
  )

  const shouldScreenCallVideo = useCallback((senderPubkey: string, isSelf: boolean): boolean => {
    const cfg = settingsRef.current
    if (!hasAnyActiveRule() || cfg.callVideoMode === 'trusted-only') return false
    const pk = senderPubkey.toLowerCase()
    if (isSelf || ownPubkeysRef.current.has(pk) || blockedSetRef.current.has(pk)) return false
    if (cfg.callVideoMode === 'screen-all') return true
    return !trustedSetRef.current.has(pk)
  }, [])

  const clearVerdictCache = useCallback(() => {
    clearFilterVerdictsStorage()
    verdictsRef.current = {}
    setVerdicts({})
    inflightScreenRef.current.clear()
    revokeAllObjectUrls()
  }, [revokeAllObjectUrls])

  const clearModelCache = useCallback(async (): Promise<void> => {
    skipNextAutoLoadRef.current = true
    inflightPreloadRef.current = null
    clearVerdictCache()
    if (workerClientRef.current?.running) {
      const requestId = `cf-clear-${++reqSeqRef.current}`
      try {
        await postWorkerRequest({ type: 'clear-cache', requestId })
      } catch {
        terminateWorker()
      }
    }
    if (!workerClientRef.current?.running) {
      try {
        if (typeof caches !== 'undefined') {
          await caches.delete(CONTENT_FILTER_CACHE_NAME)
        }
      } catch {
        // Ignore cache delete failure
      }
    }
    setModelStatus('idle')
    modelStatusRef.current = 'idle'
    setDownloadProgress(0)
    setDownloadFile(null)
    setRuntimeDevice(null)
    setModelError(null)
    pushToastRef.current?.(
      'info',
      'Content Filter cache cleared',
      'Cached safety filter model and screening verdicts removed.'
    )
  }, [clearVerdictCache, postWorkerRequest, terminateWorker])

  const getRulesPayload = useCallback((): ContentFilterRulesPayload => {
    const cfg = settingsRef.current
    return {
      filterNsfw: cfg.filterNsfw,
      filterIllegal: true,
    }
  }, [])

  const screenImageBlob = useCallback(
    async (
      cacheKey: string,
      blob: Blob,
      options?: ScreenContentOptions
    ): Promise<ContentFilterVerdict> => {
      const skipCache = Boolean(options?.skipCache)
      if (!skipCache) {
        const cached = verdictsRef.current[cacheKey]
        if (cached && (cached.status === 'safe' || cached.status === 'flagged')) {
          return cached
        }
        const inflight = inflightScreenRef.current.get(cacheKey)
        if (inflight) return await inflight
      }

      const rules = getRulesPayload()
      const fpAtStart = rulesFingerprintRef.current

      const pendingVerdict: ContentFilterVerdict = {
        status: modelStatusRef.current === 'ready' ? 'scanning' : 'downloading',
        safe: false,
        flagged: false,
        categories: [],
        checkedAt: Date.now(),
      }
      upsertVerdict(cacheKey, pendingVerdict, false)

      const task = (async (): Promise<ContentFilterVerdict> => {
        try {
          cancelInFlightRef.current = false
          const requestId = `cf-img-${++reqSeqRef.current}`
          const res = await postWorkerRequest({
            type: 'screen',
            requestId,
            blob,
            rules,
          })
          if (res.type !== 'result') {
            throw new Error('Unexpected response from content filter worker.')
          }
          const finalVerdict: ContentFilterVerdict = {
            status: res.flagged ? 'flagged' : 'safe',
            safe: res.safe && !res.flagged,
            flagged: res.flagged,
            categories: res.categories,
            reason: res.reason,
            scores: res.scores,
            checkedAt: Date.now(),
          }
          if (rulesFingerprintRef.current === fpAtStart) {
            upsertVerdict(cacheKey, finalVerdict, !skipCache)
          }
          return finalVerdict
        } catch (err) {
          if (cancelInFlightRef.current) {
            return {
              status: 'idle',
              safe: false,
              flagged: false,
              categories: [],
              checkedAt: Date.now(),
            }
          }
          const errorVerdict: ContentFilterVerdict = {
            status: 'error',
            safe: false,
            flagged: false,
            categories: [],
            error: err instanceof Error ? err.message : 'Image screening failed.',
            checkedAt: Date.now(),
          }
          if (rulesFingerprintRef.current === fpAtStart) {
            upsertVerdict(cacheKey, errorVerdict, false)
          }
          return errorVerdict
        } finally {
          if (!skipCache) {
            inflightScreenRef.current.delete(cacheKey)
          }
        }
      })()

      if (!skipCache) {
        inflightScreenRef.current.set(cacheKey, task)
      }
      return await task
    },
    [getRulesPayload, postWorkerRequest, upsertVerdict]
  )

  const screenImageAttachment = useCallback(
    async (
      cacheKey: string,
      image: ImageAttachment,
      senderPubkey: string,
      options?: ScreenImageAttachmentOptions
    ): Promise<ContentFilterVerdict> => {
      const pk = senderPubkey.toLowerCase()
      if (blockedSetRef.current.has(pk)) {
        return {
          status: 'flagged',
          safe: false,
          flagged: true,
          categories: [],
          reason: 'Sender is muted / blocked',
          checkedAt: Date.now(),
        }
      }

      const isSelf = ownPubkeysRef.current.has(pk)
      const isTrusted = isSelf || trustedSetRef.current.has(pk)
      const allowedByFilter = shouldScreenMedia(pk, isSelf)
      if (!isTrusted && !allowedByFilter) {
        return {
          status: 'error',
          safe: false,
          flagged: false,
          categories: [],
          error: 'Untrusted media screening is disabled in Content Filter settings.',
          checkedAt: Date.now(),
        }
      }

      // Return immediately if already screened & safe with live blob URL
      const existing = verdictsRef.current[cacheKey]
      if (existing?.status === 'safe' && safeObjectUrlsRef.current.has(cacheKey)) {
        return existing
      }
      if (existing?.status === 'flagged') {
        return existing
      }

      const inflight = inflightScreenRef.current.get(cacheKey)
      if (inflight) return await inflight

      const fpAtStart = rulesFingerprintRef.current
      const rules = getRulesPayload()

      // Mark scanning/downloading immediately so UI shows progress before any network fetch settles
      if (!existing || existing.status !== 'safe') {
        upsertVerdict(
          cacheKey,
          {
            status: modelStatusRef.current === 'ready' ? 'scanning' : 'downloading',
            safe: false,
            flagged: false,
            categories: [],
            checkedAt: Date.now(),
          },
          false
        )
      }

      const task = (async (): Promise<ContentFilterVerdict> => {
        try {
          // 1. Fetch & SHA-256 verify raw bytes in memory ONLY (never mounted into DOM <img>)
          let blob = await downloadAndVerifyMediaBlob(image, () => {
            if (blockedSetRef.current.has(pk)) {
              throw new Error('Sender is muted / blocked.')
            }
            const stillTrusted =
              ownPubkeysRef.current.has(pk) || trustedSetRef.current.has(pk)
            if (!stillTrusted && !shouldScreenMedia(pk, ownPubkeysRef.current.has(pk))) {
              throw new Error('Untrusted media screening is disabled.')
            }
          })

          // Optional explicit hex key decryption if not already decrypted via image.encryption
          if (!image.encryption && options?.decryptKeyHex && options?.ivHex) {
            blob = await decryptBlobWithHexKey(
              blob,
              options.decryptKeyHex,
              options.ivHex,
              image.mime
            )
          }

          if (blockedSetRef.current.has(pk)) {
            throw new Error('Sender was muted while screening.')
          }

          // 2. If a valid persisted 'safe' verdict existed across reload, reveal cleanly without re-running model
          if (existing?.status === 'safe' && rulesFingerprintRef.current === fpAtStart) {
            storeSafeObjectUrl(cacheKey, blob, pk)
            return existing
          }

          // 3. Run on-device safety screening in Web Worker BEFORE any objectUrl is created!
          cancelInFlightRef.current = false
          const requestId = `cf-att-${++reqSeqRef.current}`
          const res = await postWorkerRequest({
            type: 'screen',
            requestId,
            blob,
            rules,
          })
          if (res.type !== 'result') {
            throw new Error('Unexpected response from content filter worker.')
          }

          const finalVerdict: ContentFilterVerdict = {
            status: res.flagged ? 'flagged' : 'safe',
            safe: res.safe && !res.flagged,
            flagged: res.flagged,
            categories: res.categories,
            reason: res.reason,
            scores: res.scores,
            checkedAt: Date.now(),
          }

          if (rulesFingerprintRef.current === fpAtStart && !blockedSetRef.current.has(pk)) {
            if (finalVerdict.safe && !finalVerdict.flagged) {
              storeSafeObjectUrl(cacheKey, blob, pk)
            } else if (finalVerdict.flagged && !finalVerdict.categories.includes('illegal')) {
              // Hold raw blob ONLY for non-illegal flags in case user explicitly clicks "Reveal anyway"
              storeFlaggedBlobForReveal(cacheKey, blob, pk)
            }
            upsertVerdict(cacheKey, finalVerdict, true)
          }
          return finalVerdict
        } catch (err) {
          if (cancelInFlightRef.current) {
            return {
              status: 'idle',
              safe: false,
              flagged: false,
              categories: [],
              checkedAt: Date.now(),
            }
          }
          const errorVerdict: ContentFilterVerdict = {
            status: 'error',
            safe: false,
            flagged: false,
            categories: [],
            error: err instanceof Error ? err.message : 'Unable to screen media attachment.',
            checkedAt: Date.now(),
          }
          if (rulesFingerprintRef.current === fpAtStart) {
            upsertVerdict(cacheKey, errorVerdict, false)
          }
          return errorVerdict
        } finally {
          inflightScreenRef.current.delete(cacheKey)
        }
      })()

      inflightScreenRef.current.set(cacheKey, task)
      return await task
    },
    [
      shouldScreenMedia,
      getRulesPayload,
      upsertVerdict,
      storeSafeObjectUrl,
      storeFlaggedBlobForReveal,
      postWorkerRequest,
    ]
  )

  const screenExternalImageUrl = useCallback(
    async (
      cacheKey: string,
      url: string,
      senderPubkey: string,
      options?: ScreenContentOptions
    ): Promise<ContentFilterVerdict> => {
      const pk = senderPubkey.trim().toLowerCase()
      if (pk && blockedSetRef.current.has(pk)) {
        return {
          status: 'flagged',
          safe: false,
          flagged: true,
          categories: [],
          reason: 'Sender is muted / blocked',
          checkedAt: Date.now(),
        }
      }

      const safeHttpsUrl = parseSafeHttpsImageUrl(url)
      if (!safeHttpsUrl) {
        const invalidVerdict: ContentFilterVerdict = {
          status: 'error',
          safe: false,
          flagged: false,
          categories: [],
          error: 'Unable to verify image safety',
          checkedAt: Date.now(),
        }
        upsertVerdict(cacheKey, invalidVerdict, false)
        return invalidVerdict
      }

      const skipCache = Boolean(options?.skipCache)
      const pinSafeUrl = Boolean(options?.pinSafeUrl)
      const existing = verdictsRef.current[cacheKey]
      if (!skipCache) {
        if (existing?.status === 'safe' && safeObjectUrlsRef.current.has(cacheKey)) {
          if (pinSafeUrl) {
            pinSafeKey(cacheKey)
          }
          const liveUrl = safeObjectUrlsRef.current.get(cacheKey)
          if (liveUrl) {
            safeObjectUrlsRef.current.delete(cacheKey)
            safeObjectUrlsRef.current.set(cacheKey, liveUrl)
          }
          return existing
        }
        if (existing?.status === 'flagged') {
          return existing
        }
        const inflight = inflightScreenRef.current.get(cacheKey)
        if (inflight) {
          if (pinSafeUrl) pinSafeKey(cacheKey)
          return await inflight
        }
      }

      const fpAtStart = rulesFingerprintRef.current
      const rules = getRulesPayload()

      if (skipCache || !existing || existing.status !== 'safe') {
        upsertVerdict(
          cacheKey,
          {
            status: modelStatusRef.current === 'ready' ? 'scanning' : 'downloading',
            safe: false,
            flagged: false,
            categories: [],
            checkedAt: Date.now(),
          },
          false
        )
      }

      const task = (async (): Promise<ContentFilterVerdict> => {
        try {
          // 1. Fetch raw image bytes in-memory ONLY (never mounted into DOM <img>)
          const blob = await fetchExternalImageBlob(safeHttpsUrl)

          if (pk && blockedSetRef.current.has(pk)) {
            return {
              status: 'flagged',
              safe: false,
              flagged: true,
              categories: [],
              reason: 'Sender is muted / blocked',
              checkedAt: Date.now(),
            }
          }

          // 2. If a valid persisted 'safe' verdict matches current rules, reveal cleanly without re-running model
          if (
            !skipCache &&
            existing?.status === 'safe' &&
            existing.safe &&
            !existing.flagged &&
            rulesFingerprintRef.current === fpAtStart
          ) {
            storeSafeObjectUrl(cacheKey, blob, pk || undefined, pinSafeUrl)
            return existing
          }

          // 3. Always run on-device safety classifier in Web Worker BEFORE any objectUrl is created
          cancelInFlightRef.current = false
          const requestId = `cf-ext-${++reqSeqRef.current}`
          const res = await postWorkerRequest({
            type: 'screen',
            requestId,
            blob,
            rules,
          })
          if (res.type !== 'result') {
            throw new Error('Unexpected response from content filter worker.')
          }

          const finalVerdict: ContentFilterVerdict = {
            status: res.flagged ? 'flagged' : 'safe',
            safe: res.safe && !res.flagged,
            flagged: res.flagged,
            categories: res.categories,
            reason: res.reason,
            scores: res.scores,
            checkedAt: Date.now(),
          }

          if (rulesFingerprintRef.current === fpAtStart && !(pk && blockedSetRef.current.has(pk))) {
            if (finalVerdict.safe && !finalVerdict.flagged) {
              storeSafeObjectUrl(cacheKey, blob, pk || undefined, pinSafeUrl)
            } else if (finalVerdict.flagged && !finalVerdict.categories.includes('illegal')) {
              // Hold raw blob ONLY for non-illegal flags so explicit user Reveal works cleanly
              storeFlaggedBlobForReveal(cacheKey, blob, pk || undefined)
            }
            upsertVerdict(cacheKey, finalVerdict, true)
          }
          return finalVerdict
        } catch {
          if (cancelInFlightRef.current) {
            return {
              status: 'idle',
              safe: false,
              flagged: false,
              categories: [],
              checkedAt: Date.now(),
            }
          }
          const errorVerdict: ContentFilterVerdict = {
            status: 'error',
            safe: false,
            flagged: false,
            categories: [],
            error: 'Unable to verify image safety',
            checkedAt: Date.now(),
          }
          if (rulesFingerprintRef.current === fpAtStart) {
            upsertVerdict(cacheKey, errorVerdict, false)
          }
          return errorVerdict
        } finally {
          if (!skipCache) {
            inflightScreenRef.current.delete(cacheKey)
          }
        }
      })()

      if (!skipCache) {
        inflightScreenRef.current.set(cacheKey, task)
      }
      return await task
    },
    [
      getRulesPayload,
      pinSafeKey,
      upsertVerdict,
      storeSafeObjectUrl,
      storeFlaggedBlobForReveal,
      postWorkerRequest,
    ]
  )

  const getVerdict = useCallback((cacheKey: string): ContentFilterVerdict | null => {
    return verdictsRef.current[cacheKey] ?? null
  }, [])

  const getSafeImageObjectUrl = useCallback(
    (cacheKey: string): string | null => {
      void safeUrlVersion
      const verdict = verdictsRef.current[cacheKey]
      if (!verdict || verdict.status !== 'safe' || !verdict.safe || verdict.flagged) {
        return null
      }
      return safeObjectUrlsRef.current.get(cacheKey) ?? null
    },
    [safeUrlVersion]
  )

  const revealFlaggedImage = useCallback((cacheKey: string): string | null => {
    const verdict = verdictsRef.current[cacheKey]
    // Strictly refuse reveal if flagged as 'illegal'
    if (verdict?.categories.includes('illegal')) {
      return null
    }
    const existing = revealedFlaggedUrlsRef.current.get(cacheKey)
    if (existing) {
      revealedFlaggedUrlsRef.current.delete(cacheKey)
      revealedFlaggedUrlsRef.current.set(cacheKey, existing)
      return existing
    }
    const blob = flaggedBlobsRef.current.get(cacheKey)
    if (!blob) return null
    const url = URL.createObjectURL(blob)
    revealedFlaggedUrlsRef.current.set(cacheKey, url)
    while (revealedFlaggedUrlsRef.current.size > MAX_FLAGGED_REVEAL_BLOBS) {
      const oldestKey = revealedFlaggedUrlsRef.current.keys().next().value
      if (!oldestKey) break
      const oldestUrl = revealedFlaggedUrlsRef.current.get(oldestKey)
      revealedFlaggedUrlsRef.current.delete(oldestKey)
      if (oldestUrl) {
        try {
          URL.revokeObjectURL(oldestUrl)
        } catch {
          // Ignore revoke failure
        }
      }
    }
    setSafeUrlVersion((v) => v + 1)
    return url
  }, [])

  const revokeForSender = useCallback((senderPubkey: string) => {
    const pk = senderPubkey.toLowerCase()
    const keys = keysBySenderRef.current.get(pk)
    if (!keys || keys.size === 0) return
    for (const key of keys) {
      const safeUrl = safeObjectUrlsRef.current.get(key)
      if (safeUrl) {
        try {
          URL.revokeObjectURL(safeUrl)
        } catch {
          // Ignore
        }
        safeObjectUrlsRef.current.delete(key)
      }
      pinnedSafeKeysRef.current.delete(key)
      const revUrl = revealedFlaggedUrlsRef.current.get(key)
      if (revUrl) {
        try {
          URL.revokeObjectURL(revUrl)
        } catch {
          // Ignore
        }
        revealedFlaggedUrlsRef.current.delete(key)
      }
      flaggedBlobsRef.current.delete(key)
    }
    keysBySenderRef.current.delete(pk)
    setSafeUrlVersion((v) => v + 1)
  }, [])

  const resetAll = useCallback(() => {
    skipNextAutoLoadRef.current = true
    cancelInFlightRef.current = false
    terminateWorker()
    revokeAllObjectUrls()
    clearFilterVerdictsStorage()
    const fresh = { ...DEFAULT_CONTENT_FILTER_SETTINGS }
    settingsRef.current = fresh
    rulesFingerprintRef.current = computeRulesFingerprint(fresh)
    setSettings(fresh)
    verdictsRef.current = {}
    setVerdicts({})
    setModelStatus('idle')
    modelStatusRef.current = 'idle'
    setDownloadProgress(0)
    setDownloadFile(null)
    setRuntimeDevice(null)
    setModelError(null)
  }, [terminateWorker, revokeAllObjectUrls])

  const cachedVerdictCount = useMemo(
    () =>
      Object.values(verdicts).filter((v) => v.status === 'safe' || v.status === 'flagged').length,
    [verdicts]
  )

  return useMemo<ContentFilterEngine>(
    () => ({
      settings,
      updateSettings,
      modelId: CONTENT_FILTER_MODEL_ID,
      modelLabel: CONTENT_FILTER_MODEL_LABEL,
      modelStatus,
      downloadProgress,
      downloadFile,
      runtimeDevice,
      modelError,
      webGpuSupported,
      preloadModel,
      cancelDownload,
      clearModelCache,
      clearVerdictCache,
      cachedVerdictCount,
      shouldScreenMedia,
      shouldAllowScreenedCallVideo,
      shouldScreenCallVideo,
      verdicts,
      getVerdict,
      screenImageAttachment,
      screenExternalImageUrl,
      screenImageBlob,
      getSafeImageObjectUrl,
      revealFlaggedImage,
      revokeForSender,
      resetAll,
    }),
    [
      settings,
      updateSettings,
      modelStatus,
      downloadProgress,
      downloadFile,
      runtimeDevice,
      modelError,
      webGpuSupported,
      preloadModel,
      cancelDownload,
      clearModelCache,
      clearVerdictCache,
      cachedVerdictCount,
      shouldScreenMedia,
      shouldAllowScreenedCallVideo,
      shouldScreenCallVideo,
      verdicts,
      getVerdict,
      screenImageAttachment,
      screenExternalImageUrl,
      screenImageBlob,
      getSafeImageObjectUrl,
      revealFlaggedImage,
      revokeForSender,
      resetAll,
    ]
  )
}
