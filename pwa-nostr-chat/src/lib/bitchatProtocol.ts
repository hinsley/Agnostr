import { sha256 } from '@noble/hashes/sha256'
import { verifyEvent, type Event as NostrEvent, type EventTemplate } from 'nostr-tools'
import type {
  GeoMessage,
  ImageAttachment,
  LocationNote,
  ReactionSummary,
  ReplyReference,
  VoiceMemoAttachment,
} from '../types/protocol.ts'
import type { TorrentAttachment } from '../types/torrent.ts'
import { normalizeGeohash } from './geohash.ts'
import { parseInlineChatVoice } from './inlineChatVoice.ts'
import { parseInlineChatImage } from './inlineChatImage.ts'
import { bytesToHex, formatDisplayHandle } from './identity.ts'
import { isOffMainThreadWorkerSupported, mineNip13OffMainThread } from './offMainThread.ts'
import { buildTorrentTag, parseTorrentFromTags } from './torrentProtocol.ts'
import {
  getTopicSlug,
  isCelestialNonEarthChannel,
  isTopicChannel,
  makeCelestialChannelKey,
  normalizeBitchatChannelKey,
  normalizeTopicSlug,
  parseCelestialChannelKey,
  TOPIC_CHANNEL_PREFIX,
} from './bitchatChannel.ts'

export const KIND_LOCATION_NOTE = 1
export const KIND_NIP25_REACTION = 7
export const KIND_SEAL = 13
export const KIND_DM_RUMOR = 14
export const KIND_GIFT_WRAP = 1059
export const KIND_GEOHASH_CHAT = 20000
export const KIND_GEOHASH_PRESENCE = 20001
export const KIND_EPHEMERAL_REACTION = 20007
export const KIND_NAMED_BITCHAT_CHAT = 23333

export const DEFAULT_POW_TARGET_BITS = 8
const MAX_INBOUND_TAGS = 64
const MAX_TAG_VALUES = 12
const MAX_TAG_VALUE_LEN = 1024
const MAX_VERIFIED_CACHE = 1500
const MAX_INVALID_CACHE = 500

const verifiedEventIds = new Set<string>()
const invalidEventIds = new Set<string>()
const utf8Encoder = new TextEncoder()

export function clearProtocolCaches(): void {
  verifiedEventIds.clear()
  invalidEventIds.clear()
}

/**
 * Returns cached verification verdict (`true` / `false`) or `null` if unknown.
 */
export function getEventVerificationCacheResult(id: string): boolean | null {
  if (!id) return null
  if (verifiedEventIds.has(id)) return true
  if (invalidEventIds.has(id)) return false
  return null
}

/**
 * Populates the O(1) verification cache from off-main-thread batch verification
 * so subsequent `verifyEventCached(ev)` calls hit the cache in ~0.001ms.
 */
export function markEventVerifiedCached(id: string, ok: boolean): void {
  if (!id || typeof id !== 'string') return
  if (ok) {
    invalidEventIds.delete(id)
    if (verifiedEventIds.has(id)) {
      verifiedEventIds.delete(id)
    } else if (verifiedEventIds.size >= MAX_VERIFIED_CACHE) {
      const first = verifiedEventIds.values().next().value
      if (first) verifiedEventIds.delete(first)
    }
    verifiedEventIds.add(id)
  } else {
    verifiedEventIds.delete(id)
    rememberInvalid(id)
  }
}

export function isWithinTagLimits(tags: unknown): tags is string[][] {
  if (!Array.isArray(tags) || tags.length > MAX_INBOUND_TAGS) return false
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length > MAX_TAG_VALUES) return false
    for (const val of tag) {
      if (typeof val !== 'string' || val.length > MAX_TAG_VALUE_LEN) return false
    }
  }
  return true
}

export function verifyEventCached(event: NostrEvent): boolean {
  if (!event || typeof event.id !== 'string' || typeof event.pubkey !== 'string') return false
  const eventId = event.id
  if (verifiedEventIds.has(eventId)) {
    // Refresh LRU recency
    verifiedEventIds.delete(eventId)
    verifiedEventIds.add(eventId)
    return true
  }
  if (invalidEventIds.has(eventId)) return false
  if (!isWithinTagLimits(event.tags)) {
    rememberInvalid(eventId)
    return false
  }
  try {
    const ok = verifyEvent(event)
    if (ok) {
      markEventVerifiedCached(eventId, true)
    } else {
      rememberInvalid(eventId)
    }
    return ok
  } catch {
    rememberInvalid(eventId)
    return false
  }
}

function rememberInvalid(id: string): void {
  if (invalidEventIds.has(id)) {
    invalidEventIds.delete(id)
  } else if (invalidEventIds.size >= MAX_INVALID_CACHE) {
    const first = invalidEventIds.values().next().value
    if (first) invalidEventIds.delete(first)
  }
  invalidEventIds.add(id)
}

export function getTagValue(tags: string[][], name: string): string | null {
  for (const tag of tags) {
    if (tag[0] === name && typeof tag[1] === 'string') {
      return tag[1]
    }
  }
  return null
}

export function hasTagPair(tags: string[][], name: string, value: string): boolean {
  for (const tag of tags) {
    if (tag[0] === name && tag[1] === value) return true
  }
  return false
}

export function extractGeohashTag(tags: string[][]): string | null {
  const raw = getTagValue(tags, 'g')
  if (!raw) return null
  const parsed = parseCelestialChannelKey(raw)
  if (!parsed) return null
  return makeCelestialChannelKey(parsed.bodyId, parsed.geohash)
}

function buildCelestialGeohashTags(rawGeohash: string): string[][] {
  const parsed = parseCelestialChannelKey(rawGeohash)
  if (parsed) {
    const canonical = makeCelestialChannelKey(parsed.bodyId, parsed.geohash)
    if (canonical) {
      return parsed.bodyId === 'earth'
        ? [['g', canonical]]
        : [
            ['g', canonical],
            ['body', parsed.bodyId],
          ]
    }
  }
  return [['g', normalizeGeohash(rawGeohash)]]
}

/**
 * Extracts a validated ephemeral `kind: 23333` topic channel slug from the `d` tag.
 */
export function extractTopicChannelTag(tags: string[][]): string | null {
  const raw = getTagValue(tags, 'd')
  if (!raw) return null
  return normalizeTopicSlug(raw)
}

/**
 * Leading zero bits of a 64-char hex event ID (NIP-13).
 */
export function leadingZeroBitsHex(idHex: string): number {
  let count = 0
  for (let i = 0; i < idHex.length; i++) {
    const nibble = Number.parseInt(idHex[i], 16)
    if (Number.isNaN(nibble)) return 0
    if (nibble === 0) {
      count += 4
    } else {
      if (nibble < 2) count += 3
      else if (nibble < 4) count += 2
      else if (nibble < 8) count += 1
      break
    }
  }
  return count
}

/**
 * Validated NIP-13 difficulty (matching Bitchat NostrPoW.validatedDifficulty).
 * Returns committed target bits if actual leading zero bits >= committed, else 0.
 */
export function getValidatedPowBits(idHex: string, tags: string[][]): number {
  let nonceTag: string[] | null = null
  for (let i = tags.length - 1; i >= 0; i--) {
    if (tags[i][0] === 'nonce') {
      nonceTag = tags[i]
      break
    }
  }
  if (!nonceTag || nonceTag.length < 3) return 0
  const committed = Number.parseInt(nonceTag[2], 10)
  if (!Number.isFinite(committed) || committed <= 0 || committed > 256) return 0
  return leadingZeroBitsHex(idHex) >= committed ? committed : 0
}

function leadingZeroBitsBytes(bytes: Uint8Array): number {
  let total = 0
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (b === 0) {
      total += 8
    } else {
      let mask = 0x80
      while ((b & mask) === 0 && mask > 0) {
        total += 1
        mask >>= 1
      }
      break
    }
  }
  return total
}

/**
 * Non-blocking NIP-13 proof-of-work miner matching Bitchat's `["nonce", 16-hex, target]` tag.
 * Runs completely off the main thread in `mediaCrypto.worker.ts` when Web Workers are available,
 * falling back to a yielding main-thread loop only when Workers are unavailable.
 */
export async function mineNip13NonceTag(
  template: EventTemplate,
  pubkeyHex: string,
  targetBits = DEFAULT_POW_TARGET_BITS,
  timeCapMs = 450
): Promise<string[] | null> {
  const target = Math.max(0, Math.min(20, Math.floor(targetBits)))
  if (target === 0) return null

  if (isOffMainThreadWorkerSupported()) {
    try {
      return await mineNip13OffMainThread(template, pubkeyHex, target, timeCapMs)
    } catch {
      // Fall back cleanly to yielding main-thread PoW loop
    }
  }

  const targetStr = String(target)
  const deadline = performance.now() + timeCapMs
  let nonce = Math.floor(Math.random() * 0xffffffff)
  let attempts = 0

  while (performance.now() < deadline) {
    const nonceHex = nonce.toString(16).padStart(16, '0')
    const tagsWithNonce = [...template.tags, ['nonce', nonceHex, targetStr]]
    const serialized = JSON.stringify([
      0,
      pubkeyHex.toLowerCase(),
      template.created_at,
      template.kind,
      tagsWithNonce,
      template.content,
    ])
    const hash = sha256(utf8Encoder.encode(serialized))
    if (leadingZeroBitsBytes(hash) >= target) {
      return ['nonce', nonceHex, targetStr]
    }
    nonce += 1
    attempts += 1
    if (attempts % 512 === 0) {
      await new Promise<void>((r) => globalThis.setTimeout(r, 0))
    }
  }

  return null
}

const BITCHAT_TAGGED_MENTION_RE =
  /(?:^|[\s([,"'“‘])@([^\s@#\n](?:[^@#\n]{0,30}[^\s@#\n])?#[0-9a-fA-F]{4})(?=$|[\s.,!?;:)\]}"'’])/g

const SIMPLE_MENTION_RE =
  /(?:^|[\s([,"'“‘])@([\p{L}\p{N}_.-]{1,32})(?=$|[\s.,!?;:)\]}"'’])/gu

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function extractMentions(content: string): string[] {
  if (!content || !content.includes('@')) return []
  const found = new Set<string>()
  const taggedRanges: Array<[number, number]> = []

  // 1. Capture full Bitchat #xxxx-suffixed mentions first (supporting spaces & Unicode)
  BITCHAT_TAGGED_MENTION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BITCHAT_TAGGED_MENTION_RE.exec(content)) !== null) {
    const handle = match[1]
    const atOffset = match[0].indexOf('@')
    const start = match.index + atOffset
    const end = start + 1 + handle.length
    taggedRanges.push([start, end])
    found.add(handle)
  }

  // 2. Capture single-word @handle mentions without fragmenting any #xxxx-suffixed mention
  SIMPLE_MENTION_RE.lastIndex = 0
  while ((match = SIMPLE_MENTION_RE.exec(content)) !== null) {
    const atOffset = match[0].indexOf('@')
    const start = match.index + atOffset
    if (taggedRanges.some(([rStart, rEnd]) => start >= rStart && start < rEnd)) {
      continue
    }
    found.add(match[1])
  }

  return Array.from(found)
}

export function doesContentMentionUser(
  content: string,
  mentions: readonly string[],
  nickname: string,
  pubkey: string
): boolean {
  const cleanNick = nickname.trim()
  const nickLower = cleanNick.toLowerCase()
  const pkLower = pubkey.trim().toLowerCase()
  const suffix = pkLower.length >= 4 ? pkLower.slice(-4) : ''
  const fullHandleLower = nickLower && suffix ? `${nickLower}#${suffix}` : ''

  // 1. Check pre-extracted mentions / tagged pubkeys
  for (const raw of mentions) {
    const m = raw.trim().toLowerCase()
    if (!m) continue
    if (pkLower && m === pkLower) return true
    const stripped = m.startsWith('@') ? m.slice(1) : m
    if (fullHandleLower && stripped === fullHandleLower) return true
    if (nickLower && stripped === nickLower) return true
  }

  if (!content || !cleanNick || !content.includes('@')) return false

  // 2. Check explicit #xxxx-suffixed mentions in content (exact nick#last4 match)
  //    and mask them out before checking bare @nickname mentions so `@John Doe#a1b2`
  //    never false-matches `John` or `John Doe#ffff`.
  let masked = ''
  let cursor = 0
  BITCHAT_TAGGED_MENTION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BITCHAT_TAGGED_MENTION_RE.exec(content)) !== null) {
    const handle = match[1]
    if (fullHandleLower && handle.toLowerCase() === fullHandleLower) {
      return true
    }
    const atOffset = match[0].indexOf('@')
    const start = match.index + atOffset
    const end = start + 1 + handle.length
    masked += content.slice(cursor, start) + ' '
    cursor = end
  }
  masked += content.slice(cursor)

  // 3. Boundary-aware bare @nickname match (supports spaces & Unicode)
  const bareRe = new RegExp(
    `(?:^|[\\s([,"'“‘])@${escapeRegExp(cleanNick)}(?=$|[\\s.,!?;:)\\]}"'’])`,
    'i'
  )
  return bareRe.test(masked)
}

export function isEmoteContent(content: string): boolean {
  const t = content.trim()
  return t.length >= 4 && t.startsWith('* ') && t.endsWith(' *')
}

export function buildImetaTag(memo: VoiceMemoAttachment): string[] {
  const fields: string[] = [
    'imeta',
    `url ${memo.url}`,
    `m ${memo.mime}`,
  ]
  if (memo.sha256) fields.push(`x ${memo.sha256}`)
  if (memo.size > 0) fields.push(`size ${Math.round(memo.size)}`)
  if (memo.durationSec > 0) fields.push(`duration ${memo.durationSec.toFixed(1)}`)
  if (memo.waveform.length > 0) {
    fields.push(`waveform ${memo.waveform.map((n) => Math.max(0, Math.min(100, Math.round(n)))).join(',')}`)
  }
  return fields
}

const AUDIO_URL_EXT_RE = /\.(?:webm|weba|m4a|mp4|ogg|opus|mp3|wav)(?:[?#].*)?$/i

export function parseVoiceMemoFromImeta(tags: string[][]): VoiceMemoAttachment | undefined {
  for (const tag of tags) {
    if (tag[0] !== 'imeta' || tag.length < 2) continue
    const map = new Map<string, string>()
    for (let i = 1; i < tag.length; i++) {
      const entry = tag[i]
      if (typeof entry !== 'string') continue
      const spaceIdx = entry.indexOf(' ')
      if (spaceIdx <= 0) continue
      const key = entry.slice(0, spaceIdx).trim().toLowerCase()
      const val = entry.slice(spaceIdx + 1).trim()
      if (key && val) map.set(key, val)
    }

    const url = map.get('url')
    if (!url || !/^https?:\/\//i.test(url)) continue
    const rawMime = (map.get('m') ?? '').toLowerCase()
    const hasAudioHints =
      rawMime.startsWith('audio/') ||
      (rawMime === 'video/webm' && (map.has('duration') || map.has('waveform'))) ||
      AUDIO_URL_EXT_RE.test(url)
    if (!hasAudioHints) continue

    const sha256Hex = (map.get('x') ?? '').toLowerCase()
    const size = Number.parseInt(map.get('size') ?? '0', 10)
    const durationSec = Number.parseFloat(map.get('duration') ?? '0')
    const rawWave = map.get('waveform')
    let waveform: number[] = []
    if (rawWave) {
      waveform = rawWave
        .split(/[,\s]+/)
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isFinite(n))
        .slice(0, 64)
        .map((n) => Math.max(4, Math.min(100, n)))
    }
    if (waveform.length === 0) {
      waveform = Array.from({ length: 32 }, (_, idx) => 22 + ((idx * 19) % 45))
    }

    let server: string | undefined
    try {
      server = new URL(url).origin
    } catch {
      server = undefined
    }

    return {
      url,
      mime: rawMime.startsWith('audio/') ? rawMime : 'audio/webm',
      size: Number.isFinite(size) && size > 0 ? size : 0,
      durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
      waveform,
      sha256: /^[0-9a-f]{64}$/.test(sha256Hex) ? sha256Hex : '',
      server,
    }
  }
  return undefined
}

export function buildImageImetaTag(image: ImageAttachment): string[] {
  const fields: string[] = [
    'imeta',
    `url ${image.url}`,
    `m ${image.mime}`,
  ]
  if (image.sha256) fields.push(`x ${image.sha256}`)
  if (image.size > 0) fields.push(`size ${Math.round(image.size)}`)
  if (image.width > 0 && image.height > 0) {
    fields.push(`dim ${Math.round(image.width)}x${Math.round(image.height)}`)
  }
  if (image.alt && image.alt.trim()) {
    fields.push(`alt ${image.alt.trim().slice(0, 120)}`)
  }
  return fields
}

const IMAGE_URL_EXT_RE = /\.(?:webp|jpe?g|png|gif|avif|bmp)(?:[?#].*)?$/i

export function parseImageFromImeta(tags: string[][]): ImageAttachment | undefined {
  for (const tag of tags) {
    if (tag[0] !== 'imeta' || tag.length < 2) continue
    const map = new Map<string, string>()
    for (let i = 1; i < tag.length; i++) {
      const entry = tag[i]
      if (typeof entry !== 'string') continue
      const spaceIdx = entry.indexOf(' ')
      if (spaceIdx <= 0) continue
      const key = entry.slice(0, spaceIdx).trim().toLowerCase()
      const val = entry.slice(spaceIdx + 1).trim()
      if (key && val) map.set(key, val)
    }

    const url = map.get('url')
    if (!url || !/^https?:\/\//i.test(url)) continue
    const rawMime = (map.get('m') ?? '').toLowerCase()
    if (rawMime === 'image/svg+xml') continue // Disallow SVG scripts
    const hasImageHints = rawMime.startsWith('image/') || IMAGE_URL_EXT_RE.test(url)
    if (!hasImageHints) continue

    const sha256Hex = (map.get('x') ?? '').toLowerCase()
    const size = Number.parseInt(map.get('size') ?? '0', 10)
    let width = 0
    let height = 0
    const rawDim = map.get('dim')
    if (rawDim) {
      const dimMatch = /^(\d{1,5})x(\d{1,5})$/i.exec(rawDim.trim())
      if (dimMatch) {
        width = Number.parseInt(dimMatch[1], 10)
        height = Number.parseInt(dimMatch[2], 10)
      }
    }
    const alt = map.get('alt')?.trim().slice(0, 120) || undefined

    let server: string | undefined
    try {
      server = new URL(url).origin
    } catch {
      server = undefined
    }

    return {
      url,
      mime: rawMime.startsWith('image/') ? rawMime : 'image/webp',
      sha256: /^[0-9a-f]{64}$/.test(sha256Hex) ? sha256Hex : '',
      size: Number.isFinite(size) && size > 0 ? size : 0,
      width: Number.isFinite(width) && width > 0 ? width : 0,
      height: Number.isFinite(height) && height > 0 ? height : 0,
      alt,
      server,
    }
  }
  return undefined
}

export const AGNOSTR_CLIENT_TAG = 'agnostr'

export type KnownClientId = 'agnostr' | 'nymchat' | 'glubchat'

export function normalizeNonUnknownClient(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim()
  if (!clean || clean.toLowerCase() === 'unknown') return null
  return clean
}

export function detectKnownClient(opts: {
  tags?: string[][]
  clientName?: string | null
  isAgnostrClient?: boolean
  eventKind?: number
}): KnownClientId | null {
  const rawClient =
    normalizeNonUnknownClient(opts.clientName) ??
    (opts.tags ? normalizeNonUnknownClient(getTagValue(opts.tags, 'client')) : null) ??
    ''
  const clientLower = rawClient.toLowerCase()

  if (opts.isAgnostrClient || clientLower === AGNOSTR_CLIENT_TAG) {
    return 'agnostr'
  }
  if (
    clientLower === 'glub.chat' ||
    clientLower === 'glubchat' ||
    clientLower.startsWith('glub') ||
    Boolean(opts.tags?.some((t) => t[0] === 'glub'))
  ) {
    return 'glubchat'
  }
  if (
    clientLower === 'nymchat' ||
    clientLower === 'nym' ||
    clientLower.includes('nymchat') ||
    Boolean(opts.tags?.some((t) => t[0] === 'nymquote'))
  ) {
    return 'nymchat'
  }
  if (!clientLower) {
    if (opts.eventKind === KIND_NAMED_BITCHAT_CHAT) {
      return 'nymchat'
    }
    if (opts.tags?.some((t) => t[0] === 'ms' && /^\d{13}$/.test(t[1] ?? ''))) {
      return 'nymchat'
    }
  }
  return null
}

export function clientAvatarRingClass(
  clientName?: string | null,
  isAgnostrClient?: boolean
): string {
  const known = detectKnownClient({ clientName, isAgnostrClient })
  if (known === 'agnostr') return 'ag-avatar-agnostr'
  if (known === 'nymchat') return 'ag-avatar-nymchat'
  if (known === 'glubchat') return 'ag-avatar-glubchat'
  if (normalizeNonUnknownClient(clientName)) return 'ag-avatar-other-client'
  return ''
}

export function parseClientTag(tags: string[][], eventKind?: number): string | undefined {
  const raw = normalizeNonUnknownClient(getTagValue(tags, 'client'))
  if (raw) return raw
  const inferred = detectKnownClient({ tags, eventKind })
  if (inferred === 'glubchat') return 'glub.chat'
  if (inferred === 'nymchat') return 'nymchat'
  return undefined
}

export function isAgnostrClientTag(tags: string[][]): boolean {
  return getTagValue(tags, 'client')?.trim().toLowerCase() === AGNOSTR_CLIENT_TAG
}

export function formatClientDisplayName(
  raw?: string | null,
  isAgnostr?: boolean
): string | null {
  const known = detectKnownClient({ clientName: raw, isAgnostrClient: isAgnostr })
  if (known === 'agnostr') return 'Agnostr'
  if (known === 'glubchat') return 'Glub.chat'
  if (known === 'nymchat') return 'Nymchat'
  const clean = normalizeNonUnknownClient(raw)
  if (!clean) return null
  if (clean === clean.toLowerCase()) {
    return `${clean.charAt(0).toUpperCase()}${clean.slice(1)}`
  }
  return clean
}

export function buildGeohashChatTemplate(opts: {
  content: string
  geohash: string
  nickname: string
  isTeleported: boolean
  replyTo?: GeoMessage | null
  voiceMemo?: VoiceMemoAttachment
  imageAttachment?: ImageAttachment
  torrentAttachment?: TorrentAttachment
  broadcastClientTag?: boolean
  lightningAddress?: string | null
}): EventTemplate {
  const tags: string[][] = buildCelestialGeohashTags(opts.geohash)
  const cleanNick = opts.nickname.trim()
  if (cleanNick) {
    tags.push(['n', cleanNick])
  }
  if (opts.isTeleported && !isCelestialNonEarthChannel(opts.geohash)) {
    tags.push(['t', 'teleport'])
  }
  if (opts.broadcastClientTag) {
    tags.push(['client', AGNOSTR_CLIENT_TAG])
  }
  const cleanLud16 = opts.lightningAddress?.trim()
  if (cleanLud16) {
    tags.push(['lud16', cleanLud16])
  }
  if (opts.replyTo && !opts.replyTo.isSystem) {
    tags.push(['e', opts.replyTo.id, '', 'reply'])
    if (/^[0-9a-f]{64}$/i.test(opts.replyTo.pubkey)) {
      tags.push(['p', opts.replyTo.pubkey.toLowerCase()])
    }
  }
  if (opts.voiceMemo) {
    tags.push(buildImetaTag(opts.voiceMemo))
  }
  if (opts.imageAttachment) {
    tags.push(buildImageImetaTag(opts.imageAttachment))
  }
  if (opts.torrentAttachment) {
    tags.push(buildTorrentTag(opts.torrentAttachment))
  }
  return {
    kind: KIND_GEOHASH_CHAT,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: opts.content,
  }
}

export function buildNamedBitchatChatTemplate(opts: {
  content: string
  topic: string
  nickname: string
  replyTo?: GeoMessage | null
  voiceMemo?: VoiceMemoAttachment
  imageAttachment?: ImageAttachment
  torrentAttachment?: TorrentAttachment
  broadcastClientTag?: boolean
  lightningAddress?: string | null
}): EventTemplate {
  const slug = getTopicSlug(opts.topic) ?? normalizeTopicSlug(opts.topic) ?? ''
  const tags: string[][] = [['d', slug]]
  const cleanNick = opts.nickname.trim()
  if (cleanNick) {
    tags.push(['n', cleanNick])
  }
  if (opts.broadcastClientTag) {
    tags.push(['client', AGNOSTR_CLIENT_TAG])
  }
  const cleanLud16 = opts.lightningAddress?.trim()
  if (cleanLud16) {
    tags.push(['lud16', cleanLud16])
  }
  if (opts.replyTo && !opts.replyTo.isSystem) {
    tags.push(['e', opts.replyTo.id, '', 'reply'])
    if (/^[0-9a-f]{64}$/i.test(opts.replyTo.pubkey)) {
      tags.push(['p', opts.replyTo.pubkey.toLowerCase()])
    }
    tags.push(['k', String(KIND_NAMED_BITCHAT_CHAT)])
  }
  if (opts.voiceMemo) {
    tags.push(buildImetaTag(opts.voiceMemo))
  }
  if (opts.imageAttachment) {
    tags.push(buildImageImetaTag(opts.imageAttachment))
  }
  if (opts.torrentAttachment) {
    tags.push(buildTorrentTag(opts.torrentAttachment))
  }
  return {
    kind: KIND_NAMED_BITCHAT_CHAT,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: opts.content,
  }
}

export function buildPresenceTemplate(
  geohash: string,
  broadcastClientTag = false
): EventTemplate {
  // Per docs/GeohashPresenceSpec.md: empty content, ["g", geohash] (+ ["body", id] for non-Earth), optional NIP-89 client tag, NO nickname tag
  const tags: string[][] = buildCelestialGeohashTags(geohash)
  if (broadcastClientTag) {
    tags.push(['client', AGNOSTR_CLIENT_TAG])
  }
  return {
    kind: KIND_GEOHASH_PRESENCE,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  }
}

export function buildReactionTemplate(opts: {
  geohash: string
  targetEventId: string
  targetPubkey: string
  emoji: string
  broadcastClientTag?: boolean
}): EventTemplate {
  const topicSlug = getTopicSlug(opts.geohash)
  const tags: string[][] = topicSlug
    ? [
        ['d', topicSlug],
        ['e', opts.targetEventId],
        ['p', opts.targetPubkey.toLowerCase()],
        ['k', String(KIND_NAMED_BITCHAT_CHAT)],
      ]
    : [
        ...buildCelestialGeohashTags(opts.geohash),
        ['e', opts.targetEventId],
        ['p', opts.targetPubkey.toLowerCase()],
      ]
  if (opts.broadcastClientTag) {
    tags.push(['client', AGNOSTR_CLIENT_TAG])
  }
  return {
    kind: KIND_EPHEMERAL_REACTION,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: opts.emoji,
  }
}

export function buildLocationNoteTemplate(opts: {
  geohash: string
  nickname: string
  content: string
  ttlSeconds?: number
  broadcastClientTag?: boolean
}): EventTemplate {
  const now = Math.floor(Date.now() / 1000)
  const ttl = opts.ttlSeconds ?? 24 * 60 * 60
  const tags: string[][] = buildCelestialGeohashTags(opts.geohash)
  const cleanNick = opts.nickname.trim()
  if (cleanNick) tags.push(['n', cleanNick])
  tags.push(['expiration', String(now + ttl)])
  if (opts.broadcastClientTag) {
    tags.push(['client', AGNOSTR_CLIENT_TAG])
  }
  return {
    kind: KIND_LOCATION_NOTE,
    created_at: now,
    tags,
    content: opts.content.trim(),
  }
}

export function clampTimestamp(createdAt: number): number {
  const nowSec = Math.floor(Date.now() / 1000)
  return Math.min(createdAt, nowSec)
}

/**
 * Extracts Nymchat `['nymquote', quoteAuthor, quoteText]` (+ optional `['quote_pk', hex]`)
 * reply metadata and strips the redundant leading `@<quoteAuthor> ` prefix from `content`
 * when non-empty reply text remains.
 */
export function extractNymquoteReply(
  tags: readonly string[][],
  content: string
): { replyTo: ReplyReference; displayContent: string } | null {
  const quoteTag = tags.find(
    (t) =>
      Array.isArray(t) &&
      t[0] === 'nymquote' &&
      typeof t[1] === 'string' &&
      t[1].trim().length > 0 &&
      typeof t[2] === 'string' &&
      t[2].trim().length > 0
  )
  if (!quoteTag) return null

  const cleanAuthor = quoteTag[1].trim().replace(/^@+/, '').slice(0, 48)
  if (!cleanAuthor) return null

  // Strip nested leading `>` quote lines (falling back to stripped raw lines if all started with `>`)
  const rawLines = quoteTag[2].split(/\r?\n/)
  const nonNestedLines = rawLines
    .filter((line) => !line.trimStart().startsWith('>'))
    .map((line) => line.trim())
    .filter(Boolean)
  const cleanPreview = (
    nonNestedLines.length > 0
      ? nonNestedLines.join(' ')
      : rawLines
          .map((line) => line.trimStart().replace(/^>+\s*/, '').trim())
          .filter(Boolean)
          .join(' ')
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
  if (!cleanPreview) return null

  const rawQuotePk =
    tags.find((t) => Array.isArray(t) && t[0] === 'quote_pk' && typeof t[1] === 'string')?.[1]
      ?.trim()
      .toLowerCase() ?? ''
  let quotePk: string | undefined = /^[0-9a-f]{64}$/.test(rawQuotePk) ? rawQuotePk : undefined
  if (!quotePk) {
    const pTag = tags.find(
      (t) =>
        Array.isArray(t) &&
        t[0] === 'p' &&
        typeof t[1] === 'string' &&
        /^[0-9a-f]{64}$/i.test(t[1].trim())
    )
    if (pTag) quotePk = pTag[1].trim().toLowerCase()
  }

  const trimmedContent = content.trim()
  let displayContent = trimmedContent
  const leadingMentionRe = new RegExp(`^@${escapeRegExp(cleanAuthor)}(?:[:,])?\\s+`, 'i')
  const stripped = trimmedContent.replace(leadingMentionRe, '').trim()
  if (stripped.length > 0) {
    displayContent = stripped
  }

  return {
    replyTo: {
      id: '',
      ...(quotePk ? { pubkey: quotePk } : {}),
      nickname: cleanAuthor,
      preview: cleanPreview,
    },
    displayContent,
  }
}

/**
 * Selects the reply target `e` tag following NIP-10 priority:
 * 1) `reply` marker, 2) `root` marker, 3) last unmarked valid `e` tag (`length >= 16`).
 */
function findReplyETag(tags: readonly string[][]): string[] | undefined {
  const valid = tags.filter(
    (t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string' && t[1].trim().length >= 16
  )
  if (valid.length === 0) return undefined
  const replyMarked = valid.find(
    (t) => typeof t[3] === 'string' && t[3].trim().toLowerCase() === 'reply'
  )
  if (replyMarked) return replyMarked
  const rootMarked = valid.find(
    (t) => typeof t[3] === 'string' && t[3].trim().toLowerCase() === 'root'
  )
  if (rootMarked) return rootMarked
  const unmarked = valid.filter((t) => !t[3] || !t[3].trim())
  return unmarked.length > 0 ? unmarked[unmarked.length - 1] : valid[valid.length - 1]
}

export function parseGeohashChatEvent(
  event: NostrEvent,
  expectedGeohash: string,
  ownPubkeys: Set<string>,
  findMessageById?: (id: string) => GeoMessage | undefined
): GeoMessage | null {
  if (event.kind !== KIND_GEOHASH_CHAT) return null
  const gh = extractGeohashTag(event.tags)
  const expected = normalizeBitchatChannelKey(expectedGeohash) ?? normalizeGeohash(expectedGeohash)
  if (!gh || gh !== expected) return null

  const content = (event.content ?? '').trim()
  // Ignore empty teleport probe pings (matches Bitchat NostrInboundPipeline.swift L287-292)
  if (!content) return null

  const pubkey = event.pubkey.toLowerCase()
  const rawNick = getTagValue(event.tags, 'n')?.trim() ?? ''
  const nickname = rawNick || `anon${pubkey.slice(-4)}`
  const displayHandle = formatDisplayHandle(nickname, pubkey)

  const isTeleported = hasTagPair(event.tags, 't', 'teleport')
  const isOwn = ownPubkeys.has(pubkey)
  const explicitClientTag = normalizeNonUnknownClient(getTagValue(event.tags, 'client')) ?? undefined
  const clientTag =
    explicitClientTag || (!isOwn ? parseClientTag(event.tags, event.kind) : undefined)
  const isAgnostrClient = isAgnostrClientTag(event.tags)
  const proxyTag = event.tags.find((t) => t[0] === 'proxy')
  const isMeshBridge =
    Boolean(proxyTag && proxyTag.some((v) => v.toLowerCase().includes('mesh'))) ||
    Boolean(clientTag && clientTag.toLowerCase().includes('mesh')) ||
    nickname.toLowerCase().endsWith('.mesh') ||
    nickname.toLowerCase() === 'mesh-bridge'

  const nymquote = extractNymquoteReply(event.tags, content)
  const displayContent = nymquote ? nymquote.displayContent : content

  let replyTo: ReplyReference | undefined
  const eTag = findReplyETag(event.tags)
  if (eTag) {
    const targetId = eTag[1].trim()
    const parent = findMessageById?.(targetId)
    replyTo = {
      id: targetId,
      pubkey: parent?.pubkey ?? nymquote?.replyTo.pubkey ?? getTagValue(event.tags, 'p') ?? undefined,
      nickname: parent?.nickname ?? nymquote?.replyTo.nickname,
      preview: parent ? parent.content.slice(0, 120) : nymquote?.replyTo.preview,
    }
  } else if (nymquote) {
    replyTo = nymquote.replyTo
  }

  const voiceMemo =
    parseVoiceMemoFromImeta(event.tags) ?? parseInlineChatVoice(displayContent, event.tags)?.memo
  const imageAttachment =
    parseImageFromImeta(event.tags) ?? parseInlineChatImage(displayContent, event.tags)?.image
  const torrentAttachment = parseTorrentFromTags(event.tags, pubkey) ?? undefined

  return {
    id: event.id,
    geohash: gh,
    pubkey,
    nickname,
    displayHandle,
    content: displayContent,
    createdAt: clampTimestamp(event.created_at),
    tags: event.tags,
    isOwn: ownPubkeys.has(pubkey),
    isEmote: isEmoteContent(displayContent),
    isTeleported,
    isMeshBridge,
    bridgeClient: clientTag,
    clientName: clientTag,
    isAgnostrClient,
    powBits: getValidatedPowBits(event.id, event.tags),
    replyTo,
    reactions: [],
    mentions: extractMentions(content),
    voiceMemo,
    imageAttachment,
    torrentAttachment,
    deliveryStatus: 'sent',
  }
}

export function parseNamedBitchatChatEvent(
  event: NostrEvent,
  expectedChannelKey: string,
  ownPubkeys: Set<string>,
  findMessageById?: (id: string) => GeoMessage | undefined
): GeoMessage | null {
  if (event.kind !== KIND_NAMED_BITCHAT_CHAT) return null
  const slug = extractTopicChannelTag(event.tags)
  const expectedSlug = getTopicSlug(expectedChannelKey) ?? normalizeTopicSlug(expectedChannelKey)
  if (!slug || !expectedSlug || slug !== expectedSlug) return null

  const content = (event.content ?? '').trim()
  if (!content) return null

  const channelKey = `${TOPIC_CHANNEL_PREFIX}${slug}`
  const pubkey = event.pubkey.toLowerCase()
  const rawNick = getTagValue(event.tags, 'n')?.trim() ?? ''
  const nickname = rawNick || `anon${pubkey.slice(-4)}`
  const displayHandle = formatDisplayHandle(nickname, pubkey)

  const isOwn = ownPubkeys.has(pubkey)
  const explicitClientTag = normalizeNonUnknownClient(getTagValue(event.tags, 'client')) ?? undefined
  const clientTag =
    explicitClientTag || (!isOwn ? parseClientTag(event.tags, event.kind) : undefined)
  const isAgnostrClient = isAgnostrClientTag(event.tags)
  const proxyTag = event.tags.find((t) => t[0] === 'proxy')
  const isMeshBridge =
    Boolean(proxyTag && proxyTag.some((v) => v.toLowerCase().includes('mesh'))) ||
    Boolean(clientTag && clientTag.toLowerCase().includes('mesh')) ||
    nickname.toLowerCase().endsWith('.mesh') ||
    nickname.toLowerCase() === 'mesh-bridge'

  const nymquote = extractNymquoteReply(event.tags, content)
  const displayContent = nymquote ? nymquote.displayContent : content

  let replyTo: ReplyReference | undefined
  const eTag = findReplyETag(event.tags)
  if (eTag) {
    const targetId = eTag[1].trim()
    const parent = findMessageById?.(targetId)
    replyTo = {
      id: targetId,
      pubkey: parent?.pubkey ?? nymquote?.replyTo.pubkey ?? getTagValue(event.tags, 'p') ?? undefined,
      nickname: parent?.nickname ?? nymquote?.replyTo.nickname,
      preview: parent ? parent.content.slice(0, 120) : nymquote?.replyTo.preview,
    }
  } else if (nymquote) {
    replyTo = nymquote.replyTo
  }

  const voiceMemo =
    parseVoiceMemoFromImeta(event.tags) ?? parseInlineChatVoice(displayContent, event.tags)?.memo
  const imageAttachment =
    parseImageFromImeta(event.tags) ?? parseInlineChatImage(displayContent, event.tags)?.image
  const torrentAttachment = parseTorrentFromTags(event.tags, pubkey) ?? undefined

  return {
    id: event.id,
    geohash: channelKey,
    pubkey,
    nickname,
    displayHandle,
    content: displayContent,
    createdAt: clampTimestamp(event.created_at),
    tags: event.tags,
    isOwn: ownPubkeys.has(pubkey),
    isEmote: isEmoteContent(displayContent),
    isTeleported: false,
    isMeshBridge,
    bridgeClient: clientTag,
    clientName: clientTag,
    isAgnostrClient,
    powBits: getValidatedPowBits(event.id, event.tags),
    replyTo,
    reactions: [],
    mentions: extractMentions(content),
    voiceMemo,
    imageAttachment,
    torrentAttachment,
    deliveryStatus: 'sent',
  }
}

const NIP30_SHORTCODE_RE = /^:([A-Za-z0-9_]{1,40}):$/
const MAX_CUSTOM_EMOJI_URL_LEN = 2048

function isBlockedCustomEmojiHost(host: string): boolean {
  const lower = host.toLowerCase()
  if (
    !lower ||
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.localhost') ||
    lower.startsWith('127.') ||
    lower.startsWith('10.') ||
    lower.startsWith('192.168.') ||
    lower.startsWith('169.254.')
  ) {
    return true
  }
  const m172 = /^172\.(\d{1,3})\./.exec(lower)
  if (m172) {
    const second = Number.parseInt(m172[1], 10)
    if (second >= 16 && second <= 31) return true
  }
  return false
}

export function parseNip30CustomEmojiUrl(tags: string[][], content: string): string | undefined {
  if (!Array.isArray(tags)) return undefined
  const match = NIP30_SHORTCODE_RE.exec((content ?? '').trim())
  if (!match) return undefined
  const shortcode = match[1]
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== 'emoji' || tag[1] !== shortcode || typeof tag[2] !== 'string') {
      continue
    }
    const rawUrl = tag[2].trim()
    if (!rawUrl || rawUrl.length > MAX_CUSTOM_EMOJI_URL_LEN) continue
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'https:') continue
      if (parsed.username || parsed.password) continue
      if (isBlockedCustomEmojiHost(parsed.hostname)) continue
      return parsed.href
    } catch {
      continue
    }
  }
  return undefined
}

export function normalizeReactionContent(
  rawContent: string,
  tags: string[][]
): { emoji: string; customEmojiUrl?: string } | null {
  const trimmed = (rawContent ?? '').trim()
  if (trimmed === '' || trimmed === '+') {
    return { emoji: '❤️' }
  }
  if (trimmed === '-') {
    return { emoji: '👎' }
  }
  if (NIP30_SHORTCODE_RE.test(trimmed)) {
    const customEmojiUrl = parseNip30CustomEmojiUrl(tags, trimmed)
    return customEmojiUrl ? { emoji: trimmed, customEmojiUrl } : { emoji: trimmed }
  }
  if (trimmed.length > 24 || /[\s\p{Cc}]/u.test(trimmed)) {
    return null
  }
  return { emoji: trimmed }
}

export interface ParsedReaction {
  id: string
  geohash: string
  targetEventId: string
  pubkey: string
  emoji: string
  createdAt: number
  isRemoval?: boolean
  customEmojiUrl?: string
}

export function parseReactionEvent(
  event: NostrEvent,
  expectedGeohash: string
): ParsedReaction | null {
  if (event.kind !== KIND_EPHEMERAL_REACTION && event.kind !== KIND_NIP25_REACTION) return null
  if (!Array.isArray(event.tags)) return null

  const expRaw = getTagValue(event.tags, 'expiration')
  if (expRaw !== null) {
    const expSec = Number.parseInt(expRaw, 10)
    const nowSec = Math.floor(Date.now() / 1000)
    if (!Number.isFinite(expSec) || expSec <= nowSec) return null
  }

  const isNip25 = event.kind === KIND_NIP25_REACTION
  let channelKey: string | null = null
  if (isTopicChannel(expectedGeohash)) {
    const expectedSlug = getTopicSlug(expectedGeohash)
    if (!expectedSlug) return null
    if (isNip25) {
      const kVal = getTagValue(event.tags, 'k')?.trim()
      if (kVal && kVal !== String(KIND_NAMED_BITCHAT_CHAT)) return null
      const matchesTopic =
        extractTopicChannelTag(event.tags) === expectedSlug ||
        event.tags.some(
          (t) =>
            (t[0] === 'd' || t[0] === 't') &&
            typeof t[1] === 'string' &&
            normalizeTopicSlug(t[1]) === expectedSlug
        )
      if (!matchesTopic) return null
    } else {
      const slug = extractTopicChannelTag(event.tags)
      if (!slug || slug !== expectedSlug) return null
    }
    channelKey = `${TOPIC_CHANNEL_PREFIX}${expectedSlug}`
  } else {
    const expected = normalizeBitchatChannelKey(expectedGeohash) ?? normalizeGeohash(expectedGeohash)
    if (!expected) return null
    if (isNip25) {
      const kVal = getTagValue(event.tags, 'k')?.trim()
      if (kVal && kVal !== String(KIND_GEOHASH_CHAT)) return null
      const matchesGeo =
        extractGeohashTag(event.tags) === expected ||
        event.tags.some((t) => {
          if (t[0] !== 'g' || typeof t[1] !== 'string') return false
          const parsed = parseCelestialChannelKey(t[1])
          return parsed ? makeCelestialChannelKey(parsed.bodyId, parsed.geohash) === expected : false
        })
      if (!matchesGeo) return null
    } else {
      const gh = extractGeohashTag(event.tags)
      if (!gh || gh !== expected) return null
    }
    channelKey = expected
  }

  let targetEventId: string | null = null
  for (const tag of event.tags) {
    if (tag[0] === 'e' && typeof tag[1] === 'string') {
      const trimmed = tag[1].trim()
      if (trimmed) targetEventId = trimmed
    }
  }
  if (!targetEventId) return null

  const normalized = normalizeReactionContent(event.content ?? '', event.tags)
  if (!normalized) return null

  const isRemoval = isNip25 && event.tags.some((t) => t[0] === 'action' && t[1] === 'remove')
  return {
    id: event.id,
    geohash: channelKey,
    targetEventId,
    pubkey: event.pubkey.toLowerCase(),
    emoji: normalized.emoji,
    createdAt: clampTimestamp(event.created_at),
    ...(isRemoval ? { isRemoval: true } : {}),
    ...(normalized.customEmojiUrl ? { customEmojiUrl: normalized.customEmojiUrl } : {}),
  }
}

export interface ParsedInlineReaction {
  targetPrefix: string
  emoji: string
  customEmojiUrl?: string
}

const INLINE_REACTION_PREFIX = '[react:'
const INLINE_TARGET_PREFIX_RE = /^[0-9a-z_-]{4,64}$/i

/**
 * Parses a standalone Bitchat inline reaction control payload (`[react:<targetIdPrefix>:<emoji>]`).
 * Returns null if the message contains any extra prose or invalid prefix/emoji.
 */
export function parseInlineReactionControl(
  rawContent: string,
  tags?: string[][]
): ParsedInlineReaction | null {
  const trimmed = (rawContent ?? '').trim()
  if (!trimmed.startsWith(INLINE_REACTION_PREFIX) || !trimmed.endsWith(']')) {
    return null
  }
  const inner = trimmed.slice(INLINE_REACTION_PREFIX.length, -1)
  const colonIdx = inner.indexOf(':')
  if (colonIdx <= 0) return null
  const rawPrefix = inner.slice(0, colonIdx).trim()
  const rawEmoji = inner.slice(colonIdx + 1).trim()
  if (!INLINE_TARGET_PREFIX_RE.test(rawPrefix)) return null
  if (!rawEmoji || rawEmoji.includes('[') || rawEmoji.includes(']')) return null
  const normalized = normalizeReactionContent(rawEmoji, tags ?? [])
  if (!normalized) return null
  return {
    targetPrefix: rawPrefix.toLowerCase(),
    emoji: normalized.emoji,
    ...(normalized.customEmojiUrl ? { customEmojiUrl: normalized.customEmojiUrl } : {}),
  }
}

/**
 * Applies toggle semantics for `(emoji, pubkey)` onto a message's reaction list:
 * adds `pubkey` if absent, removes `pubkey` if present (dropping the pill when empty).
 */
export function toggleReactionOnList(
  reactions: readonly ReactionSummary[],
  opts: {
    emoji: string
    pubkey: string
    ownPubkeys: ReadonlySet<string>
    customEmojiUrl?: string
  }
): ReactionSummary[] {
  const pk = opts.pubkey.trim().toLowerCase()
  if (!pk) return reactions as ReactionSummary[]
  const idx = reactions.findIndex((r) => r.emoji === opts.emoji)
  if (idx !== -1) {
    const rec = reactions[idx]
    const hasActor = rec.pubkeys.some((p) => p.toLowerCase() === pk)
    if (hasActor) {
      const pubkeys = rec.pubkeys.filter((p) => p.toLowerCase() !== pk)
      if (pubkeys.length === 0) {
        return reactions.filter((_, i) => i !== idx)
      }
      const copy = [...reactions]
      copy[idx] = {
        ...rec,
        count: pubkeys.length,
        pubkeys,
        reactedByMe: pubkeys.some((p) => opts.ownPubkeys.has(p.toLowerCase())),
      }
      return copy
    }
    const pubkeys = [...rec.pubkeys, pk]
    const customEmojiUrl = rec.customEmojiUrl ?? opts.customEmojiUrl
    const copy = [...reactions]
    copy[idx] = {
      emoji: rec.emoji,
      count: pubkeys.length,
      pubkeys,
      reactedByMe: rec.reactedByMe || opts.ownPubkeys.has(pk),
      ...(customEmojiUrl ? { customEmojiUrl } : {}),
    }
    return copy
  }
  if (reactions.length >= 64) return reactions as ReactionSummary[]
  return [
    ...reactions,
    {
      emoji: opts.emoji,
      count: 1,
      pubkeys: [pk],
      reactedByMe: opts.ownPubkeys.has(pk),
      ...(opts.customEmojiUrl ? { customEmojiUrl: opts.customEmojiUrl } : {}),
    },
  ]
}

/**
 * Pure helper to fold standalone `[react:<idPrefix>:<emoji>]` control rows into their
 * matching target messages' reaction lists (toggle semantics) and strip all standalone
 * control rows from the returned timeline.
 */
export function foldInlineReactionsInMessages<
  T extends {
    id: string
    wireId?: string
    pubkey?: string
    senderPubkey?: string
    content: string
    isSystem?: boolean
    createdAt: number
    tags?: string[][]
    reactions?: ReactionSummary[]
    voiceMemo?: unknown
    imageAttachment?: unknown
    torrentAttachment?: unknown
  },
>(messages: readonly T[], ownPubkeys: Set<string>): T[] {
  const normal: T[] = []
  const controls: Array<{
    id: string
    createdAt: number
    pubkey: string
    parsed: ParsedInlineReaction
  }> = []
  const seenControlIds = new Set<string>()

  for (const m of messages) {
    if (!m.isSystem && !m.voiceMemo && !m.imageAttachment && !m.torrentAttachment) {
      const parsed = parseInlineReactionControl(m.content, m.tags)
      if (parsed) {
        const ctrlId = (m.id || '').toLowerCase()
        if (!ctrlId || !seenControlIds.has(ctrlId)) {
          if (ctrlId) seenControlIds.add(ctrlId)
          const actorPk = (m.pubkey ?? m.senderPubkey ?? '').trim().toLowerCase()
          if (actorPk) {
            controls.push({
              id: m.id,
              createdAt: m.createdAt,
              pubkey: actorPk,
              parsed,
            })
          }
        }
        continue
      }
    }
    normal.push(m)
  }

  if (controls.length === 0) {
    return normal.length === messages.length ? (messages as T[]) : normal
  }

  controls.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))

  const result = normal.slice()
  const findTargetIndex = (prefix: string): number => {
    let prefixIdx = -1
    for (let i = 0; i < result.length; i += 1) {
      const item = result[i]
      if (item.isSystem) continue
      const idLower = (item.id || '').toLowerCase()
      const wireLower = (item.wireId || '').toLowerCase()
      if (idLower === prefix || (wireLower && wireLower === prefix)) {
        return i
      }
      if (
        prefixIdx === -1 &&
        (idLower.startsWith(prefix) || (wireLower && wireLower.startsWith(prefix)))
      ) {
        prefixIdx = i
      }
    }
    return prefixIdx
  }

  for (const ctrl of controls) {
    const targetIdx = findTargetIndex(ctrl.parsed.targetPrefix)
    if (targetIdx === -1) continue
    const target = result[targetIdx]
    const nextReactions = toggleReactionOnList(target.reactions ?? [], {
      emoji: ctrl.parsed.emoji,
      pubkey: ctrl.pubkey,
      ownPubkeys,
      customEmojiUrl: ctrl.parsed.customEmojiUrl,
    })
    result[targetIdx] = {
      ...target,
      reactions: nextReactions,
    }
  }

  return result
}

export function parseLocationNoteEvent(
  event: NostrEvent,
  expectedGeohash: string,
  ownPubkeys: Set<string>
): LocationNote | null {
  if (event.kind !== KIND_LOCATION_NOTE) return null
  const gh = extractGeohashTag(event.tags)
  const expected = normalizeBitchatChannelKey(expectedGeohash) ?? normalizeGeohash(expectedGeohash)
  if (!gh || gh !== expected) return null
  const content = (event.content ?? '').trim()
  if (!content) return null

  const nowSec = Math.floor(Date.now() / 1000)
  const expRaw = getTagValue(event.tags, 'expiration')
  const createdAt = clampTimestamp(event.created_at)
  const expiresAt = expRaw ? Number.parseInt(expRaw, 10) : createdAt + 24 * 60 * 60
  if (!Number.isFinite(expiresAt) || expiresAt <= nowSec) return null

  const pubkey = event.pubkey.toLowerCase()
  const nickname = getTagValue(event.tags, 'n')?.trim() || `anon${pubkey.slice(-4)}`

  return {
    id: event.id,
    geohash: gh,
    pubkey,
    nickname,
    displayHandle: formatDisplayHandle(nickname, pubkey),
    content,
    createdAt,
    expiresAt,
    isOwn: ownPubkeys.has(pubkey),
  }
}

export function createSystemMessage(geohash: string, content: string): GeoMessage {
  const randomBytes = new Uint8Array(8)
  crypto.getRandomValues(randomBytes)
  return {
    id: `sys-${Date.now()}-${bytesToHex(randomBytes)}`,
    geohash: normalizeBitchatChannelKey(geohash) ?? normalizeGeohash(geohash),
    pubkey: 'system',
    nickname: 'system',
    displayHandle: 'system',
    content,
    createdAt: Math.floor(Date.now() / 1000),
    tags: [],
    isOwn: false,
    isSystem: true,
    isTeleported: false,
    isMeshBridge: false,
    powBits: 0,
    reactions: [],
    mentions: [],
  }
}
