export interface PostLinkRef {
  rawUrl: string
  canonicalUrl: string
  handle: string
  statusId: string
}

export interface PostEmbedMedia {
  type: 'image' | 'video' | 'gif'
  url: string
  thumbnailUrl?: string
  width?: number
  height?: number
  alt?: string
}

export interface PostEmbedQuote {
  authorName: string
  authorHandle: string
  text: string
  url: string
}

export interface PostCardPreview {
  id: string
  url: string
  authorName: string
  authorHandle: string
  authorAvatarUrl?: string
  text: string
  createdAt?: number
  media: PostEmbedMedia[]
  quote?: PostEmbedQuote
  communityNote?: string
  likes?: number
  retweets?: number
  replies?: number
}

const ALLOWED_POST_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'vxtwitter.com',
  'www.vxtwitter.com',
  'fxtwitter.com',
  'www.fxtwitter.com',
  'fixupx.com',
  'www.fixupx.com',
  'fixvx.com',
  'www.fixvx.com',
])

const POST_URL_RE =
  /(^|[\s(<[{"'])(?:(https?:\/\/))?((?:(?:www|mobile)\.)?(?:x\.com|twitter\.com|vxtwitter\.com|fxtwitter\.com|fixupx\.com|fixvx\.com)\/(?:i\/web|[A-Za-z0-9_]{1,32})\/status(?:es)?\/([0-9]{1,22})[^\s<>"'`]*)/gi

const MAX_CACHE_ENTRIES = 200
const POSITIVE_TTL_MS = 60 * 60 * 1000
const NEGATIVE_TTL_MS = 60 * 1000
const FETCH_TIMEOUT_MS = 7_000
const MAX_MEDIA_ITEMS = 4
const MAX_TEXT_CHARS = 1200

interface CacheEntry {
  value: PostCardPreview | null
  expiresAt: number
}

const previewCache = new Map<string, CacheEntry>()
const inFlightRequests = new Map<string, Promise<PostCardPreview | null>>()

function isSafeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:') return undefined
  if (parsed.username || parsed.password || parsed.port) return undefined
  if (!/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(parsed.hostname)) return undefined
  if (/\.(?:localhost|local|internal|test|invalid)$/i.test(parsed.hostname)) return undefined
  return parsed.toString()
}

function toPositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return Math.trunc(raw)
}

function toNonNegativeInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined
  return Math.trunc(raw)
}

function truncateText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`
}

function canonicalPostUrl(handle: string, statusId: string): string {
  const cleanHandle = handle.replace(/^@+/, '').trim()
  if (!cleanHandle || cleanHandle.toLowerCase() === 'i') {
    return `https://x.com/i/status/${encodeURIComponent(statusId)}`
  }
  return `https://x.com/${encodeURIComponent(cleanHandle)}/status/${encodeURIComponent(statusId)}`
}

function isStatusSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  return lower === 'status' || lower === 'statuses'
}

function isHlsUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.m3u8')
  } catch {
    return /\.m3u8(?:$|\?)/i.test(url)
  }
}

function pickBestVideoUrl(rec: Record<string, unknown>): string | undefined {
  const directUrl = isSafeHttpsUrl(rec.url)
  const rawFormat = typeof rec.format === 'string' ? rec.format.toLowerCase() : ''
  if (directUrl && !isHlsUrl(directUrl) && !rawFormat.includes('mpegurl') && rawFormat !== 'm3u8') {
    return directUrl
  }

  const candidateLists = [rec.formats, rec.variants]
  let bestMp4: { url: string; bitrate: number } | null = null
  for (const list of candidateLists) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const fmt = entry as Record<string, unknown>
      const url = isSafeHttpsUrl(fmt.url)
      if (!url || isHlsUrl(url)) continue
      const container = typeof fmt.container === 'string' ? fmt.container.toLowerCase() : ''
      const contentType =
        typeof fmt.content_type === 'string'
          ? fmt.content_type.toLowerCase()
          : typeof fmt.format === 'string'
            ? fmt.format.toLowerCase()
            : ''
      const isMp4 =
        container === 'mp4' ||
        contentType.includes('mp4') ||
        /\.mp4(?:$|\?)/i.test(url)
      if (!isMp4) continue
      const bitrate = toNonNegativeInt(fmt.bitrate) ?? 0
      if (!bestMp4 || bitrate >= bestMp4.bitrate) {
        bestMp4 = { url, bitrate }
      }
    }
  }

  return bestMp4?.url ?? directUrl
}

/**
 * Extracts up to `maxLinks` unique x.com / twitter.com status links from message text,
 * supporting https://, http://, bare domain links, /status/ and /statuses/, while
 * skipping links inside fenced (```) or inline (`) code spans.
 */
export function extractPostEmbedLinks(content: string, maxLinks = 2): PostLinkRef[] {
  if (!content || maxLinks <= 0 || !/\/status(?:es)?\//i.test(content)) return []

  const results: PostLinkRef[] = []
  const seenStatusIds = new Set<string>()
  const matcher = new RegExp(POST_URL_RE.source, POST_URL_RE.flags)

  for (const match of content.matchAll(matcher)) {
    const leading = match[1] ?? ''
    const scheme = match[2] ?? ''
    const hostAndPath = match[3] ?? ''
    const start = (match.index ?? 0) + leading.length
    const before = content.slice(0, start)
    // Skip literal examples inside fenced or inline code spans
    if (
      (before.match(/```/g)?.length ?? 0) % 2 === 1 ||
      (before.slice(before.lastIndexOf('\n') + 1).match(/`/g)?.length ?? 0) % 2 === 1
    ) {
      continue
    }

    const rawUrl = `${scheme}${hostAndPath}`.replace(/[),.!?;:\]>]+$/, '')
    if (!rawUrl || rawUrl.length > 2048) continue

    const normalizedInput = /^https?:\/\//i.test(rawUrl)
      ? rawUrl.replace(/^http:\/\//i, 'https://')
      : `https://${rawUrl}`

    let parsed: URL
    try {
      parsed = new URL(normalizedInput)
    } catch {
      continue
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      continue
    }
    const host = parsed.hostname.toLowerCase()
    if (!ALLOWED_POST_HOSTS.has(host)) continue

    const segments = parsed.pathname.split('/').filter(Boolean)
    let handle = ''
    let statusId = ''
    if (
      segments.length >= 4 &&
      segments[0].toLowerCase() === 'i' &&
      segments[1].toLowerCase() === 'web' &&
      isStatusSegment(segments[2]) &&
      /^[0-9]{1,22}$/.test(segments[3])
    ) {
      handle = 'i'
      statusId = segments[3]
    } else if (
      segments.length >= 3 &&
      isStatusSegment(segments[1]) &&
      /^[A-Za-z0-9_]{1,32}$/.test(segments[0]) &&
      /^[0-9]{1,22}$/.test(segments[2])
    ) {
      handle = segments[0]
      statusId = segments[2]
    } else {
      continue
    }

    if (seenStatusIds.has(statusId)) continue
    seenStatusIds.add(statusId)

    results.push({
      rawUrl,
      canonicalUrl: canonicalPostUrl(handle, statusId),
      handle,
      statusId,
    })

    if (results.length >= maxLinks) break
  }

  return results
}

function parseCommunityNote(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return truncateText(raw, 420)
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>
    const candidate =
      typeof rec.text === 'string'
        ? rec.text
        : typeof rec.summary === 'string'
          ? rec.summary
          : ''
    if (candidate.trim()) return truncateText(candidate, 420)
  }
  return undefined
}

function parseFxMediaList(mediaRaw: unknown): PostEmbedMedia[] {
  if (!mediaRaw || typeof mediaRaw !== 'object') return []
  const mediaObj = mediaRaw as Record<string, unknown>
  const combined: unknown[] =
    Array.isArray(mediaObj.all) && mediaObj.all.length > 0
      ? mediaObj.all
      : [
          ...(Array.isArray(mediaObj.photos) ? mediaObj.photos : []),
          ...(Array.isArray(mediaObj.videos) ? mediaObj.videos : []),
        ]

  const out: PostEmbedMedia[] = []
  const seenUrls = new Set<string>()

  for (const item of combined) {
    if (out.length >= MAX_MEDIA_ITEMS) break
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>

    const rawType = typeof rec.type === 'string' ? rec.type.toLowerCase() : ''
    let type: PostEmbedMedia['type']
    if (rawType === 'video') {
      type = 'video'
    } else if (rawType === 'gif' || rawType === 'animated_gif') {
      type = 'gif'
    } else if (rawType === 'image' || rawType === 'photo' || !rawType) {
      type = 'image'
    } else {
      continue
    }

    const safeUrl =
      type === 'video' || type === 'gif' ? pickBestVideoUrl(rec) : isSafeHttpsUrl(rec.url)
    if (!safeUrl || seenUrls.has(safeUrl)) continue

    const sizeObj =
      rec.size && typeof rec.size === 'object' ? (rec.size as Record<string, unknown>) : null
    const width = toPositiveInt(rec.width) ?? toPositiveInt(sizeObj?.width)
    const height = toPositiveInt(rec.height) ?? toPositiveInt(sizeObj?.height)
    const thumbnailUrl = isSafeHttpsUrl(rec.thumbnail_url ?? rec.thumbnailUrl)
    const rawAlt =
      typeof rec.altText === 'string'
        ? rec.altText
        : typeof rec.alt === 'string'
          ? rec.alt
          : undefined
    const alt = rawAlt?.trim() ? truncateText(rawAlt, 240) : undefined

    seenUrls.add(safeUrl)
    out.push({
      type,
      url: safeUrl,
      thumbnailUrl,
      width,
      height,
      alt,
    })
  }

  return out
}

function parseFxQuote(quoteRaw: unknown): PostEmbedQuote | undefined {
  if (!quoteRaw || typeof quoteRaw !== 'object') return undefined
  const q = quoteRaw as Record<string, unknown>
  const author =
    q.author && typeof q.author === 'object' ? (q.author as Record<string, unknown>) : null
  const authorHandle =
    typeof author?.screen_name === 'string'
      ? author.screen_name.trim().replace(/^@+/, '')
      : ''
  const authorName =
    typeof author?.name === 'string' && author.name.trim()
      ? author.name.trim()
      : authorHandle
        ? `@${authorHandle}`
        : ''
  const text = typeof q.text === 'string' ? truncateText(q.text, 400) : ''
  if (!authorName && !text) return undefined

  const qId = typeof q.id === 'string' ? q.id.trim() : ''
  const rawQUrl = isSafeHttpsUrl(q.url)
  const url =
    authorHandle && /^[0-9]{1,22}$/.test(qId)
      ? canonicalPostUrl(authorHandle, qId)
      : rawQUrl ?? 'https://x.com'

  return {
    authorName: authorName || 'Quoted post',
    authorHandle: authorHandle || 'unknown',
    text,
    url,
  }
}

function parseFxResponse(raw: unknown, ref: PostLinkRef): PostCardPreview | null {
  if (!raw || typeof raw !== 'object') return null
  const envelope = raw as Record<string, unknown>
  const tweetRaw = envelope.tweet
  if (!tweetRaw || typeof tweetRaw !== 'object') return null
  const tweet = tweetRaw as Record<string, unknown>

  const author =
    tweet.author && typeof tweet.author === 'object'
      ? (tweet.author as Record<string, unknown>)
      : null
  const authorHandle =
    typeof author?.screen_name === 'string' && author.screen_name.trim()
      ? author.screen_name.trim().replace(/^@+/, '')
      : ref.handle !== 'i'
        ? ref.handle
        : ''
  const authorName =
    typeof author?.name === 'string' && author.name.trim()
      ? author.name.trim()
      : authorHandle
  const text = typeof tweet.text === 'string' ? truncateText(tweet.text, MAX_TEXT_CHARS) : ''
  const media = parseFxMediaList(tweet.media)

  if (!authorName && !text && media.length === 0) return null

  const id =
    typeof tweet.id === 'string' && /^[0-9]{1,22}$/.test(tweet.id.trim())
      ? tweet.id.trim()
      : ref.statusId

  return {
    id,
    url: canonicalPostUrl(authorHandle || ref.handle, id),
    authorName: authorName || 'Post',
    authorHandle: authorHandle || 'post',
    authorAvatarUrl: isSafeHttpsUrl(author?.avatar_url),
    text,
    createdAt: toPositiveInt(tweet.created_timestamp) ?? toPositiveInt(tweet.date_epoch),
    media,
    quote: parseFxQuote(tweet.quote),
    communityNote: parseCommunityNote(tweet.community_note ?? tweet.communityNote),
    likes: toNonNegativeInt(tweet.likes),
    retweets: toNonNegativeInt(tweet.retweets),
    replies: toNonNegativeInt(tweet.replies),
  }
}

function parseVxMediaList(data: Record<string, unknown>): PostEmbedMedia[] {
  const out: PostEmbedMedia[] = []
  const seenUrls = new Set<string>()

  const extended = Array.isArray(data.media_extended) ? data.media_extended : []
  for (const item of extended) {
    if (out.length >= MAX_MEDIA_ITEMS) break
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>

    const rawType = typeof rec.type === 'string' ? rec.type.toLowerCase() : ''
    let type: PostEmbedMedia['type']
    if (rawType === 'video') {
      type = 'video'
    } else if (rawType === 'gif' || rawType === 'animated_gif') {
      type = 'gif'
    } else if (rawType === 'image' || rawType === 'photo' || !rawType) {
      type = 'image'
    } else {
      continue
    }

    const safeUrl =
      type === 'video' || type === 'gif' ? pickBestVideoUrl(rec) : isSafeHttpsUrl(rec.url)
    if (!safeUrl || seenUrls.has(safeUrl)) continue

    const sizeObj =
      rec.size && typeof rec.size === 'object' ? (rec.size as Record<string, unknown>) : null
    const width = toPositiveInt(sizeObj?.width) ?? toPositiveInt(rec.width)
    const height = toPositiveInt(sizeObj?.height) ?? toPositiveInt(rec.height)
    const thumbnailUrl = isSafeHttpsUrl(rec.thumbnail_url ?? rec.thumbnailUrl)
    const rawAlt =
      typeof rec.altText === 'string'
        ? rec.altText
        : typeof rec.alt === 'string'
          ? rec.alt
          : undefined
    const alt = rawAlt?.trim() ? truncateText(rawAlt, 240) : undefined

    seenUrls.add(safeUrl)
    out.push({
      type,
      url: safeUrl,
      thumbnailUrl,
      width,
      height,
      alt,
    })
  }

  if (out.length === 0 && Array.isArray(data.mediaURLs)) {
    for (const rawMediaUrl of data.mediaURLs) {
      if (out.length >= MAX_MEDIA_ITEMS) break
      const safeUrl = isSafeHttpsUrl(rawMediaUrl)
      if (!safeUrl || seenUrls.has(safeUrl)) continue
      seenUrls.add(safeUrl)
      out.push({ type: 'image', url: safeUrl })
    }
  }

  return out
}

function parseVxQuote(data: Record<string, unknown>): PostEmbedQuote | undefined {
  const qrt = data.qrt
  if (!qrt || typeof qrt !== 'object') return undefined
  const q = qrt as Record<string, unknown>
  const authorHandle =
    typeof q.user_screen_name === 'string' ? q.user_screen_name.trim().replace(/^@+/, '') : ''
  const authorName =
    typeof q.user_name === 'string' && q.user_name.trim()
      ? q.user_name.trim()
      : authorHandle
        ? `@${authorHandle}`
        : ''
  const text = typeof q.text === 'string' ? truncateText(q.text, 400) : ''
  if (!authorName && !text) return undefined

  const qId = typeof q.tweetID === 'string' ? q.tweetID.trim() : ''
  const rawQUrl = isSafeHttpsUrl(q.tweetURL) ?? isSafeHttpsUrl(data.qrtURL)
  const url =
    authorHandle && /^[0-9]{1,22}$/.test(qId)
      ? canonicalPostUrl(authorHandle, qId)
      : rawQUrl ?? 'https://x.com'

  return {
    authorName: authorName || 'Quoted post',
    authorHandle: authorHandle || 'unknown',
    text,
    url,
  }
}

function parseVxResponse(raw: unknown, ref: PostLinkRef): PostCardPreview | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>

  const authorHandle =
    typeof data.user_screen_name === 'string' && data.user_screen_name.trim()
      ? data.user_screen_name.trim().replace(/^@+/, '')
      : ref.handle !== 'i'
        ? ref.handle
        : ''
  const authorName =
    typeof data.user_name === 'string' && data.user_name.trim()
      ? data.user_name.trim()
      : authorHandle
  const text = typeof data.text === 'string' ? truncateText(data.text, MAX_TEXT_CHARS) : ''
  const media = parseVxMediaList(data)

  if (!authorName && !text && media.length === 0) return null

  const id =
    typeof data.tweetID === 'string' && /^[0-9]{1,22}$/.test(data.tweetID.trim())
      ? data.tweetID.trim()
      : ref.statusId

  return {
    id,
    url: canonicalPostUrl(authorHandle || ref.handle, id),
    authorName: authorName || 'Post',
    authorHandle: authorHandle || 'post',
    authorAvatarUrl: isSafeHttpsUrl(data.user_profile_image_url),
    text,
    createdAt: toPositiveInt(data.date_epoch),
    media,
    quote: parseVxQuote(data),
    communityNote: parseCommunityNote(data.communityNote),
    likes: toNonNegativeInt(data.likes),
    retweets: toNonNegativeInt(data.retweets),
    replies: toNonNegativeInt(data.replies),
  }
}

async function fetchJsonSimple(endpoint: string): Promise<unknown | null> {
  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    // Plain GET with no custom headers avoids unnecessary CORS preflight requests
    const res = await fetch(endpoint, {
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    })
    if (!res.ok) return null
    return (await res.json()) as unknown
  } catch {
    return null
  } finally {
    globalThis.clearTimeout(timer)
  }
}

function readCache(key: string): { hit: boolean; value: PostCardPreview | null } {
  const entry = previewCache.get(key)
  if (!entry) return { hit: false, value: null }
  if (entry.expiresAt <= Date.now()) {
    previewCache.delete(key)
    return { hit: false, value: null }
  }
  // Refresh LRU recency
  previewCache.delete(key)
  previewCache.set(key, entry)
  return { hit: true, value: entry.value }
}

function writeCache(key: string, value: PostCardPreview | null): void {
  previewCache.delete(key)
  if (previewCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = previewCache.keys().next().value
    if (oldestKey !== undefined) {
      previewCache.delete(oldestKey)
    }
  }
  previewCache.set(key, {
    value,
    expiresAt: Date.now() + (value ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
  })
}

export function getCachedPostCardPreview(statusId: string): PostCardPreview | null | undefined {
  const entry = previewCache.get(statusId)
  if (!entry || entry.expiresAt <= Date.now()) return undefined
  return entry.value
}

/**
 * Fetches client-side post metadata primarily from api.fxtwitter.com (CORS-enabled,
 * no preflight) with api.vxtwitter.com as secondary fallback, LRU caching, in-flight
 * deduplication, 7s timeout, and strict HTTPS validation. Fails silently (`null`).
 */
export function fetchPostCardPreview(ref: PostLinkRef): Promise<PostCardPreview | null> {
  const cacheKey = ref.statusId
  const cached = readCache(cacheKey)
  if (cached.hit) return Promise.resolve(cached.value)

  const pending = inFlightRequests.get(cacheKey)
  if (pending) return pending

  const job = (async (): Promise<PostCardPreview | null> => {
    const path = `${encodeURIComponent(ref.handle)}/status/${encodeURIComponent(ref.statusId)}`

    // Primary: api.fxtwitter.com (works directly in Chrome with full CORS & zero preflight)
    const fxRaw = await fetchJsonSimple(`https://api.fxtwitter.com/${path}`)
    const fxParsed = fxRaw ? parseFxResponse(fxRaw, ref) : null
    if (fxParsed) {
      writeCache(cacheKey, fxParsed)
      return fxParsed
    }

    // Secondary fallback: api.vxtwitter.com
    const vxRaw = await fetchJsonSimple(`https://api.vxtwitter.com/${path}`)
    const vxParsed = vxRaw ? parseVxResponse(vxRaw, ref) : null
    writeCache(cacheKey, vxParsed)
    return vxParsed
  })().finally(() => {
    inFlightRequests.delete(cacheKey)
  })

  inFlightRequests.set(cacheKey, job)
  return job
}
