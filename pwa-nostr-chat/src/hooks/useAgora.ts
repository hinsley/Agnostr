import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Event as NostrEvent, EventTemplate, Filter } from 'nostr-tools'
import type {
  AgoraActionResult,
  AgoraArticle,
  AgoraCustomList,
  AgoraDensity,
  AgoraEngine,
  AgoraFeedFilter,
  AgoraFeedItem,
  AgoraFeedTab,
  AgoraMuteList,
  AgoraNip05Status,
  AgoraNip65RelayList,
  AgoraNote,
  AgoraNoteStats,
  AgoraNotification,
  AgoraPoll,
  AgoraPollResults,
  AgoraProfile,
  AgoraProfileDraft,
  AgoraProfileTab,
  AgoraProfileViewState,
  AgoraPublishNoteOptions,
  AgoraThreadState,
  AgoraTrendingHashtag,
  AgoraUploadedMedia,
  AgoraZapperSummary,
} from '../types/agora.ts'
import type { PushPokePayload } from '../types/notifications.ts'
import type { ToastLevel } from '../types/protocol.ts'
import type { NotifyAgoraInput } from './useNotifications.ts'
import { CORE_DM_RELAYS } from '../lib/geoRelays.ts'
import {
  AGORA_PROFILE_RELAYS,
  AGORA_SEARCH_RELAYS,
  AGORA_SOCIAL_RELAYS,
  EMPTY_NOTE_STATS,
  KIND_AGORA_BOOKMARK_LIST,
  KIND_AGORA_DELETE,
  KIND_AGORA_FOLLOW_LIST,
  KIND_AGORA_NOTE,
  KIND_AGORA_PROFILE,
  KIND_AGORA_REACTION,
  KIND_AGORA_RELAY_LIST,
  KIND_AGORA_REPOST,
  KIND_AGORA_ZAP_RECEIPT,
  buildAgoraNoteTemplate,
  buildBookmarkListTemplate,
  buildDeleteEventTemplate,
  buildDeletionTemplate,
  buildFollowListTemplate,
  buildProfileMetadataTemplate,
  buildReactionLikeTemplate,
  buildRepostTemplate,
  isHex64,
  normalizeHashtag,
  parseAgoraJumpTarget,
  parseAgoraNote,
  parseAgoraProfile,
  parseAgoraRepost,
  parseBookmarkList,
  parseFollowList,
  parseNip65RelayList,
  parseZapReceipt,
  sanitizeHttpUrl,
} from '../lib/agoraProtocol.ts'
import {
  buildAgoraPollResponseTemplate,
  buildAgoraPollTemplate,
  buildMuteListTemplate,
  buildPeopleListTemplate,
  clearAllAgoraExtrasStorage,
  deduplicateFeedItems,
  doesNoteMatchMuteList,
  EMPTY_MUTE_LIST,
  getCachedNip05Status,
  KIND_AGORA_ARTICLE,
  KIND_AGORA_MUTE_LIST,
  KIND_AGORA_PEOPLE_LIST,
  KIND_AGORA_POLL,
  KIND_AGORA_POLL_RESPONSE,
  loadAgoraDensity,
  loadCachedCustomLists,
  loadCachedFeed,
  loadCachedMuteList,
  parseAgoraArticle,
  parseAgoraPoll,
  parseAgoraPollResponse,
  parseMuteList,
  parsePeopleList,
  saveAgoraDensity,
  saveCachedCustomLists,
  saveCachedFeed,
  saveCachedMuteList,
  verifyNip05Identifier,
} from '../lib/agoraExtras.ts'
import {
  cleanMimeType,
  DEFAULT_BLOSSOM_SERVERS,
  MAX_MEDIA_BLOB_BYTES,
  uploadBlobToBlossom,
} from '../lib/blossom.ts'
import { verifyEventCached } from '../lib/bitchatProtocol.ts'
import { normalizeRelayUrl } from '../lib/geoRelays.ts'
import { encodeNpubSafe, type IdentityManager } from '../lib/identity.ts'
import type { RelayPool } from '../lib/relayPool.ts'
import { loadHiddenTrendingTopics, saveHiddenTrendingTopics } from '../lib/storage.ts'
import { normalizeLightningAddress } from '../lib/zaps.ts'

export const AGORA_PROFILES_STORAGE_KEY = 'agnostr:v2:agora_profiles'
export const AGORA_BOOKMARKS_STORAGE_KEY = 'agnostr:v2:agora_bookmarks'
export const AGORA_NOTIF_READ_AT_STORAGE_KEY = 'agnostr:v2:agora_notif_read_at'
const AGORA_OWN_NOTES_KEY_PREFIX = 'agnostr:agora:own_notes:v1:'

const MAX_CACHED_PROFILES = 250
const MAX_OWN_CACHED_NOTES = 40
const MAX_CACHED_BOOKMARKS = 500
const MAX_FEED_ITEMS = 260
const MAX_NOTIFICATIONS = 150
const NEGATIVE_CACHE_TTL_MS = 3 * 60 * 1000
const STATS_FRESH_TTL_MS = 60 * 1000
const LIVE_BUFFER_GRACE_MS = 2200

export interface UseAgoraOptions {
  relayPool: RelayPool
  identityManager: IdentityManager
  masterPubkey: string
  blockedSet: Set<string>
  trustedSet?: ReadonlySet<string>
  customRelays: readonly string[]
  blossomServers: readonly string[]
  pushToast?: (level: ToastLevel, title: string, detail?: string) => void
  onDiscoverProfileLud16?: (pubkey: string, lud16: string) => void
  onOwnProfileLoaded?: (rawJson: Record<string, unknown>) => void
  onProfileNameSaved?: (name: string) => void
  onNotifyAgora?: (input: NotifyAgoraInput) => void
  onNotifyPushPoke?: (payload: PushPokePayload) => void
}

type AgoraNavStackEntry =
  | { kind: 'thread'; noteId: string; relayHints?: string[] }
  | { kind: 'profile'; pubkey: string }
  | { kind: 'article'; articleId: string }

interface PollVoteBucket {
  /** voterPubkey -> { optionId, createdAt } (latest vote wins per voter) */
  votesByVoter: Map<string, { optionId: string; createdAt: number }>
}

function buildPollResultsFromBucket(
  bucket: PollVoteBucket | undefined,
  myPubkey: string
): AgoraPollResults {
  if (!bucket || bucket.votesByVoter.size === 0) {
    return { totalVotes: 0, countsByOption: {} }
  }
  const countsByOption: Record<string, number> = {}
  let myOptionId: string | undefined
  for (const [voterPk, entry] of bucket.votesByVoter.entries()) {
    countsByOption[entry.optionId] = (countsByOption[entry.optionId] ?? 0) + 1
    if (voterPk === myPubkey) {
      myOptionId = entry.optionId
    }
  }
  return {
    totalVotes: bucket.votesByVoter.size,
    countsByOption,
    ...(myOptionId ? { myOptionId } : {}),
  }
}

function slugifyListTitle(title: string): string {
  const base = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const rand = Math.random().toString(36).slice(2, 6)
  return `${base || 'list'}-${rand}`
}

interface StoredProfileEntry {
  pubkey: string
  name?: string
  displayName?: string
  about?: string
  picture?: string
  banner?: string
  nip05?: string
  lud16?: string
  website?: string
  updatedAt: number
  cachedAt: number
}

interface NoteStatsBucket {
  likers: Set<string>
  reposters: Set<string>
  replyIds: Set<string>
  zapReceipts: Map<string, { sats: number; byMe: boolean; senderPubkey?: string }>
  optimisticZapSats: number
  optimisticZapCount: number
  optimisticZappedByMe: boolean
  myLikeEventId?: string
  myUnliked: boolean
}

function createStatsBucket(): NoteStatsBucket {
  return {
    likers: new Set(),
    reposters: new Set(),
    replyIds: new Set(),
    zapReceipts: new Map(),
    optimisticZapSats: 0,
    optimisticZapCount: 0,
    optimisticZappedByMe: false,
    myUnliked: false,
  }
}

function bucketToStats(bucket: NoteStatsBucket, myPubkey: string): AgoraNoteStats {
  let receiptSats = 0
  let myReceiptSats = 0
  let myReceiptCount = 0
  const bySender = new Map<string, { sats: number; byMe: boolean }>()

  for (const r of bucket.zapReceipts.values()) {
    receiptSats += r.sats
    if (r.byMe) {
      myReceiptSats += r.sats
      myReceiptCount += 1
    }
    const senderKey = r.senderPubkey ? r.senderPubkey.toLowerCase() : r.byMe ? myPubkey : ''
    const prev = bySender.get(senderKey)
    if (prev) {
      prev.sats += r.sats
      if (r.byMe) prev.byMe = true
    } else {
      bySender.set(senderKey, { sats: r.sats, byMe: r.byMe })
    }
  }
  const extraZapSats = Math.max(0, bucket.optimisticZapSats - myReceiptSats)
  const extraZapCount = Math.max(0, bucket.optimisticZapCount - myReceiptCount)

  if (extraZapSats > 0 && myPubkey) {
    const prev = bySender.get(myPubkey)
    if (prev) {
      prev.sats += extraZapSats
      prev.byMe = true
    } else {
      bySender.set(myPubkey, { sats: extraZapSats, byMe: true })
    }
  }

  const zapBreakdown: AgoraZapperSummary[] | undefined =
    bySender.size > 0
      ? Array.from(bySender.entries())
          .map(([pubkey, entry]) => ({
            pubkey,
            sats: entry.sats,
            ...(entry.byMe ? { byMe: true } : {}),
          }))
          .sort((a, b) => {
            if (b.sats !== a.sats) return b.sats - a.sats
            if (Boolean(b.byMe) !== Boolean(a.byMe)) return a.byMe ? -1 : 1
            return a.pubkey.localeCompare(b.pubkey)
          })
      : undefined

  return {
    likes: bucket.likers.size,
    likedByMe: !bucket.myUnliked && bucket.likers.has(myPubkey),
    reposts: bucket.reposters.size,
    repostedByMe: bucket.reposters.has(myPubkey),
    replies: bucket.replyIds.size,
    zapSats: receiptSats + extraZapSats,
    zapCount: bucket.zapReceipts.size + extraZapCount,
    zappedByMe: myReceiptCount > 0 || bucket.optimisticZappedByMe,
    zapBreakdown,
  }
}

function sameZapBreakdown(
  a: readonly AgoraZapperSummary[] | undefined,
  b: readonly AgoraZapperSummary[] | undefined
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].pubkey !== b[i].pubkey ||
      a[i].sats !== b[i].sats ||
      Boolean(a[i].byMe) !== Boolean(b[i].byMe)
    ) {
      return false
    }
  }
  return true
}

function sanitizeHttpsPictureUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

function parseVerifiedProfileEvent(ev: NostrEvent): AgoraProfile | null {
  if (!ev || ev.kind !== KIND_AGORA_PROFILE || !isHex64(ev.pubkey)) return null
  if (!verifyEventCached(ev)) return null
  const parsed = parseAgoraProfile(ev)
  if (!parsed) return null
  const verifiedPubkey = ev.pubkey.toLowerCase()
  const rawLud06 =
    typeof parsed.rawJson?.lud06 === 'string'
      ? normalizeLightningAddress(parsed.rawJson.lud06)
      : null
  const resolvedLud16 = normalizeLightningAddress(parsed.lud16) ?? rawLud06 ?? parsed.lud16
  return {
    ...parsed,
    pubkey: verifiedPubkey,
    picture: sanitizeHttpsPictureUrl(parsed.picture),
    lud16: resolvedLud16,
  }
}

function loadCachedProfiles(): Record<string, AgoraProfile> {
  try {
    const raw = localStorage.getItem(AGORA_PROFILES_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return {}
    const out: Record<string, AgoraProfile> = {}
    for (const item of parsed.slice(0, MAX_CACHED_PROFILES)) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Partial<StoredProfileEntry>
      if (typeof entry.pubkey !== 'string' || !isHex64(entry.pubkey)) continue
      const pk = entry.pubkey.toLowerCase()
      out[pk] = {
        pubkey: pk,
        npub: encodeNpubSafe(pk),
        name: typeof entry.name === 'string' ? entry.name.slice(0, 80) : undefined,
        displayName:
          typeof entry.displayName === 'string' ? entry.displayName.slice(0, 80) : undefined,
        about: typeof entry.about === 'string' ? entry.about.slice(0, 1200) : undefined,
        picture: sanitizeHttpsPictureUrl(entry.picture),
        banner: sanitizeHttpUrl(entry.banner),
        nip05: typeof entry.nip05 === 'string' ? entry.nip05.slice(0, 160) : undefined,
        lud16: typeof entry.lud16 === 'string' ? entry.lud16.slice(0, 512) : undefined,
        website: sanitizeHttpUrl(entry.website, true),
        updatedAt:
          typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : 0,
      }
    }
    return out
  } catch {
    return {}
  }
}

function synthesizeProfileRawJson(profile: AgoraProfile): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (profile.name?.trim()) out.name = profile.name
  if (profile.displayName?.trim()) out.display_name = profile.displayName
  if (profile.about?.trim()) out.about = profile.about
  if (profile.picture?.trim()) out.picture = profile.picture
  if (profile.banner?.trim()) out.banner = profile.banner
  if (profile.nip05?.trim()) out.nip05 = profile.nip05
  if (profile.lud16?.trim()) out.lud16 = profile.lud16
  if (profile.website?.trim()) out.website = profile.website
  return out
}

function saveCachedProfiles(
  profiles: Record<string, AgoraProfile>,
  touchedAt: Map<string, number>,
  pinnedPubkey?: string
): void {
  try {
    const pinned = pinnedPubkey && isHex64(pinnedPubkey) ? pinnedPubkey.toLowerCase() : null
    const allEntries: StoredProfileEntry[] = Object.values(profiles)
      .map((p) => ({
        pubkey: p.pubkey,
        name: p.name,
        displayName: p.displayName,
        about: p.about,
        picture: p.picture,
        banner: p.banner,
        nip05: p.nip05,
        lud16: p.lud16,
        website: p.website,
        updatedAt: p.updatedAt,
        cachedAt: touchedAt.get(p.pubkey) ?? p.updatedAt * 1000,
      }))
      .sort((a, b) => b.cachedAt - a.cachedAt)

    let entries: StoredProfileEntry[]
    if (pinned) {
      const pinnedEntry = allEntries.find((e) => e.pubkey === pinned)
      if (pinnedEntry) {
        entries = [
          pinnedEntry,
          ...allEntries.filter((e) => e.pubkey !== pinned).slice(0, MAX_CACHED_PROFILES - 1),
        ]
      } else {
        entries = allEntries.slice(0, MAX_CACHED_PROFILES)
      }
    } else {
      entries = allEntries.slice(0, MAX_CACHED_PROFILES)
    }
    localStorage.setItem(AGORA_PROFILES_STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // Ignore storage quota errors
  }
}

function loadCachedOwnNotes(pubkey: string): AgoraNote[] {
  if (!isHex64(pubkey)) return []
  const pk = pubkey.toLowerCase()
  try {
    const raw = localStorage.getItem(`${AGORA_OWN_NOTES_KEY_PREFIX}${pk}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const byId = new Map<string, AgoraNote>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const note = parseAgoraNote(item as NostrEvent)
      if (!note || note.pubkey !== pk) continue
      byId.set(note.id, note)
    }
    return Array.from(byId.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_OWN_CACHED_NOTES)
  } catch {
    return []
  }
}

function saveCachedOwnNotes(pubkey: string, notes: readonly AgoraNote[]): void {
  if (!isHex64(pubkey)) return
  const pk = pubkey.toLowerCase()
  try {
    const byId = new Map<string, AgoraNote>()
    for (const note of notes) {
      if (note.pubkey !== pk) continue
      byId.set(note.id, note)
    }
    const rawEvents = Array.from(byId.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_OWN_CACHED_NOTES)
      .map((n) => n.rawEvent)
    localStorage.setItem(`${AGORA_OWN_NOTES_KEY_PREFIX}${pk}`, JSON.stringify(rawEvents))
  } catch {
    // Ignore storage quota errors
  }
}

function clearAllCachedOwnNotes(): void {
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key && key.startsWith(AGORA_OWN_NOTES_KEY_PREFIX)) {
        toRemove.push(key)
      }
    }
    for (const key of toRemove) {
      localStorage.removeItem(key)
    }
  } catch {
    // Ignore storage errors
  }
}

function loadCachedBookmarks(): string[] {
  try {
    const raw = localStorage.getItem(AGORA_BOOKMARKS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && isHex64(item)) {
        const id = item.toLowerCase()
        if (!seen.has(id)) {
          seen.add(id)
          out.push(id)
          if (out.length >= MAX_CACHED_BOOKMARKS) break
        }
      }
    }
    return out
  } catch {
    return []
  }
}

function saveCachedBookmarks(ids: readonly string[]): void {
  try {
    localStorage.setItem(
      AGORA_BOOKMARKS_STORAGE_KEY,
      JSON.stringify(ids.slice(0, MAX_CACHED_BOOKMARKS))
    )
  } catch {
    // Ignore storage errors
  }
}

function loadNotifReadAt(): number {
  try {
    const raw = localStorage.getItem(AGORA_NOTIF_READ_AT_STORAGE_KEY)
    const parsed = raw ? Number.parseInt(raw, 10) : 0
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

function saveNotifReadAt(tsSec: number): void {
  try {
    localStorage.setItem(AGORA_NOTIF_READ_AT_STORAGE_KEY, String(Math.floor(tsSec)))
  } catch {
    // Ignore storage errors
  }
}

function mergeFeedItems(
  existing: readonly AgoraFeedItem[],
  incoming: readonly AgoraFeedItem[],
  blocked: Set<string>,
  maxLen = MAX_FEED_ITEMS
): AgoraFeedItem[] {
  const byKey = new Map<string, AgoraFeedItem>()
  for (const item of existing) {
    if (blocked.has(item.note.pubkey)) continue
    if (item.repostedBy && blocked.has(item.repostedBy)) continue
    byKey.set(item.key, item)
  }
  for (const item of incoming) {
    if (blocked.has(item.note.pubkey)) continue
    if (item.repostedBy && blocked.has(item.repostedBy)) continue
    const prev = byKey.get(item.key)
    if (!prev || item.sortAt > prev.sortAt) {
      byKey.set(item.key, item)
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => b.sortAt - a.sortAt || b.note.createdAt - a.note.createdAt)
    .slice(0, maxLen)
}

function computeTrendingScore(note: AgoraNote, stats: AgoraNoteStats | undefined, nowSec: number): number {
  const ageHours = Math.max(0, (nowSec - note.createdAt) / 3600)
  const likes = stats?.likes ?? 0
  const reposts = stats?.reposts ?? 0
  const replies = stats?.replies ?? 0
  const zapSats = Math.min(stats?.zapSats ?? 0, 50_000)
  const engagement = likes * 2 + reposts * 4 + replies * 3 + zapSats * 0.05
  // Give rich media/text notes a slight tie-break boost when engagement is still warming up
  const base = 0.5 + (note.media.length > 0 ? 0.35 : 0)
  return (engagement + base) / Math.pow(ageHours + 2, 1.35)
}

async function detectImageDimensions(blob: Blob): Promise<string | undefined> {
  if (typeof window === 'undefined') return undefined
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob)
      const dim = bmp.width > 0 && bmp.height > 0 ? `${bmp.width}x${bmp.height}` : undefined
      bmp.close()
      return dim
    } catch {
      // Fallback below
    }
  }
  try {
    const objectUrl = URL.createObjectURL(blob)
    try {
      const dim = await new Promise<string | undefined>((resolve) => {
        const img = new Image()
        img.onload = () => {
          resolve(
            img.naturalWidth > 0 && img.naturalHeight > 0
              ? `${img.naturalWidth}x${img.naturalHeight}`
              : undefined
          )
        }
        img.onerror = () => resolve(undefined)
        img.src = objectUrl
      })
      return dim
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  } catch {
    return undefined
  }
}

export function useAgora(options: UseAgoraOptions): AgoraEngine {
  const {
    relayPool,
    identityManager,
    masterPubkey,
    blockedSet,
    trustedSet,
    customRelays,
    blossomServers,
  } = options

  const myPubkey = useMemo(
    () => (masterPubkey || identityManager.getMasterKeyMaterial().pubkey).toLowerCase(),
    [identityManager, masterPubkey]
  )
  const myPubkeyRef = useRef<string>(myPubkey)
  myPubkeyRef.current = myPubkey

  const blockedSetRef = useRef<Set<string>>(blockedSet)
  blockedSetRef.current = blockedSet

  const pushToastRef = useRef(options.pushToast)
  pushToastRef.current = options.pushToast

  const onDiscoverLud16Ref = useRef(options.onDiscoverProfileLud16)
  onDiscoverLud16Ref.current = options.onDiscoverProfileLud16

  const onOwnProfileLoadedRef = useRef(options.onOwnProfileLoaded)
  onOwnProfileLoadedRef.current = options.onOwnProfileLoaded

  const onProfileNameSavedRef = useRef(options.onProfileNameSaved)
  onProfileNameSavedRef.current = options.onProfileNameSaved

  const onNotifyAgoraRef = useRef(options.onNotifyAgora)
  onNotifyAgoraRef.current = options.onNotifyAgora

  const onNotifyPushPokeRef = useRef(options.onNotifyPushPoke)
  onNotifyPushPokeRef.current = options.onNotifyPushPoke

  const blossomServersRef = useRef<readonly string[]>(blossomServers)
  blossomServersRef.current = blossomServers

  // Lazy activation — zero relay subscriptions until user opens Agora
  const [active, setActive] = useState(false)
  const activeRef = useRef(false)
  activeRef.current = active

  // Primary tabs, filters, density & refresh
  const [activeTab, setActiveTabState] = useState<AgoraFeedTab>('following')
  const activeTabRef = useRef<AgoraFeedTab>(activeTab)
  activeTabRef.current = activeTab

  const [feedFilter, setFeedFilter] = useState<AgoraFeedFilter>('all')
  const [activeListId, setActiveListIdState] = useState<string | null>(null)
  const activeListIdRef = useRef<string | null>(activeListId)
  activeListIdRef.current = activeListId

  const [density, setDensityState] = useState<AgoraDensity>(() => loadAgoraDensity())
  const setDensity = useCallback((next: AgoraDensity) => {
    const clean: AgoraDensity = next === 'compact' ? 'compact' : 'comfortable'
    setDensityState(clean)
    saveAgoraDensity(clean)
  }, [])

  const [refreshNonce, setRefreshNonce] = useState(0)
  const [loadingFeed, setLoadingFeed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMoreByTab, setHasMoreByTab] = useState<Record<string, boolean>>({
    following: true,
    global: true,
    trending: false,
    bookmarks: false,
    notifications: false,
    articles: false,
  })

  // Dedicated per-identity cache of our own notes (posts + replies) so own posts always show across reloads
  const ownNotesRef = useRef<AgoraNote[]>([])
  const ownNotesOwner = useRef<string | null>(null)
  if (ownNotesOwner.current === null) {
    ownNotesRef.current = loadCachedOwnNotes(myPubkey)
    ownNotesOwner.current = myPubkey
  }

  // Feed item stores (hydrated instantly from localStorage cache for zero-flash paint)
  const [followingItems, setFollowingItems] = useState<AgoraFeedItem[]>(() => {
    const cachedFeed = loadCachedFeed('following')
    const ownItems: AgoraFeedItem[] = ownNotesRef.current
      .filter((n) => !n.isReply)
      .map((note) => ({
        key: `note:${note.id}`,
        kind: 'note',
        note,
        sortAt: note.createdAt,
      }))
    return ownItems.length > 0 ? mergeFeedItems(cachedFeed, ownItems, new Set()) : cachedFeed
  })
  const [globalItems, setGlobalItems] = useState<AgoraFeedItem[]>(() => loadCachedFeed('global'))
  const [listFeedItems, setListFeedItems] = useState<AgoraFeedItem[]>([])
  const [trendingCandidates, setTrendingCandidates] = useState<AgoraNote[]>([])
  const [pendingNewCount, setPendingNewCount] = useState(0)
  const [hiddenTrendingTopics, setHiddenTrendingTopics] = useState<string[]>(() =>
    loadHiddenTrendingTopics()
  )
  const hiddenTrendingSet = useMemo(
    () => new Set(hiddenTrendingTopics.map((t) => t.toLowerCase())),
    [hiddenTrendingTopics]
  )

  // Normalized caches (pre-seed notesById from cached feeds & own notes so threads/profiles/bookmarks resolve immediately)
  const [profilesByPubkey, setProfilesByPubkey] = useState<Record<string, AgoraProfile>>(() =>
    loadCachedProfiles()
  )
  const profilesRef = useRef<Record<string, AgoraProfile>>(profilesByPubkey)
  profilesRef.current = profilesByPubkey

  // Hydrate cached profile Lightning addresses (lud16 / lud06) into the Zap engine on mount
  // so peers with cached profiles (including Nymchat & Glub.chat users) are immediately zappable.
  const hydratedCachedLud16Ref = useRef(false)
  const hasDiscoverLud16 = Boolean(options.onDiscoverProfileLud16)
  useEffect(() => {
    if (hydratedCachedLud16Ref.current || !hasDiscoverLud16) return
    const discover = onDiscoverLud16Ref.current
    if (!discover) return
    hydratedCachedLud16Ref.current = true
    for (const profile of Object.values(profilesRef.current)) {
      if (!profile.lud16) continue
      const normalized = normalizeLightningAddress(profile.lud16)
      if (normalized) {
        discover(profile.pubkey, normalized)
      }
    }
  }, [hasDiscoverLud16])

  const [notesById, setNotesById] = useState<Record<string, AgoraNote>>(() => {
    const out: Record<string, AgoraNote> = {}
    for (const item of [...followingItems, ...globalItems]) {
      out[item.note.id] = item.note
    }
    for (const note of ownNotesRef.current) {
      out[note.id] = note
    }
    return out
  })
  const notesRef = useRef<Record<string, AgoraNote>>(notesById)
  notesRef.current = notesById

  const [statsByNoteId, setStatsByNoteId] = useState<Record<string, AgoraNoteStats>>({})
  const statsBucketsRef = useRef<Map<string, NoteStatsBucket>>(new Map())

  // NIP-65 outbox relay cache per author pubkey
  const [authorRelaysByPubkey, setAuthorRelaysByPubkey] = useState<
    Record<string, AgoraNip65RelayList>
  >({})
  const authorRelaysRef = useRef<Record<string, AgoraNip65RelayList>>(authorRelaysByPubkey)
  authorRelaysRef.current = authorRelaysByPubkey
  const authorRelayInFlightRef = useRef<Set<string>>(new Set())
  const authorRelayNegativeRef = useRef<Map<string, number>>(new Map())

  // Real NIP-05 verification state
  const [nip05StatusByPubkey, setNip05StatusByPubkey] = useState<
    Record<string, AgoraNip05Status>
  >({})
  const nip05CheckedKeyByPubkeyRef = useRef<Map<string, string>>(new Map())
  const nip05InFlightRef = useRef<Set<string>>(new Set())

  // NIP-51 Mute List & Custom People Lists
  const [muteList, setMuteList] = useState<AgoraMuteList>(() => loadCachedMuteList())
  const muteListRef = useRef<AgoraMuteList>(muteList)
  muteListRef.current = muteList
  const mutePubkeySet = useMemo(() => new Set(muteList.pubkeys), [muteList.pubkeys])
  const muteThreadSet = useMemo(() => new Set(muteList.threads), [muteList.threads])
  const myMuteEventRef = useRef<NostrEvent | null>(null)

  const [customLists, setCustomLists] = useState<AgoraCustomList[]>(() => loadCachedCustomLists())
  const customListsRef = useRef<AgoraCustomList[]>(customLists)
  customListsRef.current = customLists

  // NIP-23 Long-Form Articles
  const [articlesById, setArticlesById] = useState<Record<string, AgoraArticle>>({})
  const articlesByIdRef = useRef<Record<string, AgoraArticle>>(articlesById)
  articlesByIdRef.current = articlesById
  const [activeArticleId, setActiveArticleId] = useState<string | null>(null)
  const activeArticleIdRef = useRef<string | null>(activeArticleId)
  activeArticleIdRef.current = activeArticleId

  // NIP-88 Native Polls & Votes
  const [pollsById, setPollsById] = useState<Record<string, AgoraPoll>>({})
  const pollsByIdRef = useRef<Record<string, AgoraPoll>>(pollsById)
  pollsByIdRef.current = pollsById
  const [pollResultsById, setPollResultsById] = useState<Record<string, AgoraPollResults>>({})
  const pollVotesRef = useRef<Map<string, PollVoteBucket>>(new Map())

  // Deleted own note IDs (NIP-09)
  const deletedNoteIdsRef = useRef<Set<string>>(new Set())
  const [deletedVersion, setDeletedVersion] = useState(0)

  // Navigation history stack (for true Back navigation across threads, profiles & articles)
  const navStackRef = useRef<AgoraNavStackEntry[]>([])
  const [navStackDepth, setNavStackDepth] = useState(0)

  // Debounced feed cache persistence timers
  const followingCacheTimerRef = useRef<number | null>(null)
  const globalCacheTimerRef = useRef<number | null>(null)

  // Social graph & lists
  const [followingPubkeys, setFollowingPubkeys] = useState<string[]>([])
  const followingRef = useRef<string[]>(followingPubkeys)
  followingRef.current = followingPubkeys
  const followingSet = useMemo(() => new Set(followingPubkeys), [followingPubkeys])

  const [bookmarkedIds, setBookmarkedIds] = useState<string[]>(() => loadCachedBookmarks())
  const bookmarkedRef = useRef<string[]>(bookmarkedIds)
  bookmarkedRef.current = bookmarkedIds
  const bookmarkedSet = useMemo(() => new Set(bookmarkedIds), [bookmarkedIds])

  const [myNip65Relays, setMyNip65Relays] = useState<AgoraNip65RelayList | null>(null)
  const myFollowEventRef = useRef<NostrEvent | null>(null)
  const myBookmarkEventRef = useRef<NostrEvent | null>(null)

  // Notifications
  const [notifications, setNotifications] = useState<AgoraNotification[]>([])
  const [lastNotifReadAt, setLastNotifReadAt] = useState<number>(() => loadNotifReadAt())
  const notifByIdRef = useRef<Map<string, AgoraNotification>>(new Map())

  // Thread & Profile overlays
  const [thread, setThread] = useState<AgoraThreadState | null>(null)
  const threadRef = useRef<AgoraThreadState | null>(thread)
  threadRef.current = thread

  const [profileView, setProfileView] = useState<AgoraProfileViewState | null>(null)
  const profileViewRef = useRef<AgoraProfileViewState | null>(profileView)
  profileViewRef.current = profileView

  // Search & Hashtags
  const [searchQuery, setSearchQuery] = useState('')
  const [activeHashtag, setActiveHashtag] = useState<string | null>(null)
  const [searchResults, setSearchResults] = useState<AgoraNote[]>([])
  const [searchProfiles, setSearchProfiles] = useState<AgoraProfile[]>([])
  const [searchLoading, setSearchLoading] = useState(false)

  // Publishing flags
  const [publishing, setPublishing] = useState(false)
  const [uploadingMedia, setUploadingMedia] = useState(false)

  // Internal batching, dedup, cancellation refs
  const subSeqRef = useRef(0)
  const activeCancelsRef = useRef<Set<() => void>>(new Set())
  const pendingItemsRef = useRef<Map<string, AgoraFeedItem>>(new Map())
  const profileTouchedAtRef = useRef<Map<string, number>>(new Map())
  const profilePersistTimerRef = useRef<number | null>(null)

  const profileQueueRef = useRef<Set<string>>(new Set())
  const profileInFlightRef = useRef<Set<string>>(new Set())
  const profileNegativeRef = useRef<Map<string, number>>(new Map())
  const profileFlushTimerRef = useRef<number | null>(null)

  const noteQueueRef = useRef<Set<string>>(new Set())
  const noteInFlightRef = useRef<Set<string>>(new Set())
  const noteNegativeRef = useRef<Map<string, number>>(new Map())
  const noteFlushTimerRef = useRef<number | null>(null)
  const pendingRepostsByTargetRef = useRef<
    Map<string, Array<{ repostedBy: string; repostedAt: number }>>
  >(new Map())

  const statsQueueRef = useRef<Set<string>>(new Set())
  const statsFetchedAtRef = useRef<Map<string, number>>(new Map())
  const statsFetchTimerRef = useRef<number | null>(null)
  const statsStateFlushTimerRef = useRef<number | null>(null)
  const dirtyStatsIdsRef = useRef<Set<string>>(new Set())

  const threadGenRef = useRef(0)
  const profileViewGenRef = useRef(0)
  const profileRetryTimerRef = useRef<number | null>(null)
  const discoveryWarmedRef = useRef(false)

  // Resolved read & write relay lists
  const socialRelays = useMemo(() => {
    const out = new Set<string>()
    if (myNip65Relays) {
      for (const r of myNip65Relays.read.slice(0, 4)) out.add(r)
    }
    for (const r of AGORA_SOCIAL_RELAYS) out.add(r)
    for (const raw of customRelays) {
      const clean = normalizeRelayUrl(raw)
      if (clean) out.add(clean)
    }
    return Array.from(out).slice(0, 8)
  }, [myNip65Relays, customRelays])
  const socialRelaysRef = useRef<string[]>(socialRelays)
  socialRelaysRef.current = socialRelays

  const writeRelays = useMemo(() => {
    const out = new Set<string>()
    if (myNip65Relays) {
      for (const r of myNip65Relays.write.slice(0, 6)) out.add(r)
    }
    for (const r of AGORA_SOCIAL_RELAYS) out.add(r)
    for (const raw of customRelays) {
      const clean = normalizeRelayUrl(raw)
      if (clean) out.add(clean)
    }
    return Array.from(out).slice(0, 8)
  }, [myNip65Relays, customRelays])
  const writeRelaysRef = useRef<string[]>(writeRelays)
  writeRelaysRef.current = writeRelays

  const profileRelays = useMemo(() => {
    const out = new Set<string>(AGORA_PROFILE_RELAYS)
    for (const r of CORE_DM_RELAYS.slice(0, 3)) out.add(r)
    for (const r of writeRelays.slice(0, 2)) out.add(r)
    for (const r of socialRelays.slice(0, 3)) out.add(r)
    return Array.from(out).slice(0, 9)
  }, [socialRelays, writeRelays])
  const profileRelaysRef = useRef<string[]>(profileRelays)
  profileRelaysRef.current = profileRelays

  // Master-key-only signer (NEVER uses per-geohash Bitchat alias keys)
  const signMasterEvent = useCallback(
    async (template: EventTemplate) => {
      const material = identityManager.getMasterKeyMaterial()
      return await identityManager.signEventWithMaterial(template, material)
    },
    [identityManager]
  )

  const queryOneShot = useCallback(
    (
      prefix: string,
      relays: readonly string[],
      filters: Filter[],
      opts: {
        onEvent: (event: NostrEvent, relayUrl: string) => void
        timeoutMs?: number
        targetEose?: number
        onComplete?: (responseCount: number) => void
      }
    ): { promise: Promise<void>; cancel: () => void } => {
      const uniqueRelays = Array.from(new Set(relays)).filter((r) => r.startsWith('ws'))
      if (uniqueRelays.length === 0 || filters.length === 0) {
        return { promise: Promise.resolve(), cancel: () => {} }
      }

      const subId = `ag-${prefix}-${++subSeqRef.current}`
      const timeoutMs = opts.timeoutMs ?? 4200
      const targetEose = opts.targetEose ?? Math.max(1, Math.min(3, uniqueRelays.length))

      let settled = false
      const answered = new Set<string>()
      let eventCount = 0
      let unsub: (() => void) | null = null
      let timer: number | null = null
      let graceTimer: number | null = null
      let resolveFn: (() => void) | null = null

      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) {
          window.clearTimeout(timer)
          timer = null
        }
        if (graceTimer !== null) {
          window.clearTimeout(graceTimer)
          graceTimer = null
        }
        if (unsub) {
          unsub()
          unsub = null
        }
        activeCancelsRef.current.delete(finish)
        opts.onComplete?.(answered.size)
        resolveFn?.()
      }

      const promise = new Promise<void>((resolve) => {
        resolveFn = resolve
        activeCancelsRef.current.add(finish)
        timer = window.setTimeout(finish, timeoutMs)

        unsub = relayPool.subscribe(subId, uniqueRelays, filters, {
          onEvent: (ev, relayUrl) => {
            if (settled) return
            eventCount += 1
            opts.onEvent(ev, relayUrl)
          },
          onRelayReset: relay => {
            answered.delete(relay)
            if (answered.size < targetEose && graceTimer !== null) {
              window.clearTimeout(graceTimer)
              graceTimer = null
            }
          },
          onEose: relay => {
            if (settled) return
            answered.add(relay)
            if (answered.size >= uniqueRelays.length) {
              finish()
            } else if (answered.size >= targetEose && graceTimer === null) {
              // Give slower relays extra grace when fast relays returned zero events
              const graceMs = eventCount > 0 ? 240 : Math.min(1500, timeoutMs)
              graceTimer = window.setTimeout(finish, graceMs)
            }
          },
        })
      })

      return { promise, cancel: finish }
    },
    [relayPool]
  )

  // Schedule debounced localStorage persistence for profile cache (always pinning own profile)
  const schedulePersistProfiles = useCallback(() => {
    if (profilePersistTimerRef.current !== null) return
    profilePersistTimerRef.current = window.setTimeout(() => {
      profilePersistTimerRef.current = null
      saveCachedProfiles(profilesRef.current, profileTouchedAtRef.current, myPubkeyRef.current)
    }, 800)
  }, [])

  const ingestProfilesBatch = useCallback(
    (incoming: readonly AgoraProfile[]) => {
      if (incoming.length === 0) return
      const nowMs = Date.now()
      const updates: Record<string, AgoraProfile> = {}
      let changed = false

      for (const rawProfile of incoming) {
        if (!isHex64(rawProfile.pubkey)) continue
        const pk = rawProfile.pubkey.toLowerCase()
        const profile: AgoraProfile = {
          ...rawProfile,
          pubkey: pk,
          picture: sanitizeHttpsPictureUrl(rawProfile.picture),
        }
        const existing = profilesRef.current[pk]
        if (existing && existing.updatedAt > profile.updatedAt) continue
        if (
          existing &&
          existing.updatedAt === profile.updatedAt &&
          existing.name === profile.name &&
          existing.displayName === profile.displayName &&
          existing.picture === profile.picture &&
          existing.about === profile.about &&
          existing.lud16 === profile.lud16 &&
          Boolean(existing.rawJson) >= Boolean(profile.rawJson)
        ) {
          continue
        }
        updates[pk] = profile
        profileTouchedAtRef.current.set(pk, nowMs)
        profileNegativeRef.current.delete(pk)
        if (profile.lud16) {
          onDiscoverLud16Ref.current?.(pk, profile.lud16)
        }
        if (pk === myPubkeyRef.current) {
          onOwnProfileLoadedRef.current?.(profile.rawJson ?? synthesizeProfileRawJson(profile))
        }
        changed = true
      }

      if (!changed) return
      const next = { ...profilesRef.current, ...updates }
      profilesRef.current = next
      setProfilesByPubkey(next)
      schedulePersistProfiles()
    },
    [schedulePersistProfiles]
  )

  const ingestNotesBatch = useCallback((incoming: readonly AgoraNote[]) => {
    if (incoming.length === 0) return
    const updates: Record<string, AgoraNote> = {}
    let changed = false
    const myPk = myPubkeyRef.current
    const knownOwnIds = new Set(ownNotesRef.current.map((n) => n.id))
    const newOwnNotes: AgoraNote[] = []
    for (const note of incoming) {
      if (
        myPk &&
        note.pubkey === myPk &&
        !deletedNoteIdsRef.current.has(note.id) &&
        !knownOwnIds.has(note.id)
      ) {
        knownOwnIds.add(note.id)
        newOwnNotes.push(note)
      }
      if (notesRef.current[note.id]) continue
      updates[note.id] = note
      noteNegativeRef.current.delete(note.id)
      changed = true
    }
    if (newOwnNotes.length > 0 && myPk) {
      const mergedOwn = [...newOwnNotes, ...ownNotesRef.current]
        .filter((n) => !deletedNoteIdsRef.current.has(n.id))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_OWN_CACHED_NOTES)
      ownNotesRef.current = mergedOwn
      saveCachedOwnNotes(myPk, mergedOwn)
    }
    if (!changed) return
    const next = { ...notesRef.current, ...updates }
    notesRef.current = next
    setNotesById(next)
  }, [])

  const flushDirtyStats = useCallback(() => {
    if (statsStateFlushTimerRef.current !== null) {
      window.clearTimeout(statsStateFlushTimerRef.current)
      statsStateFlushTimerRef.current = null
    }
    if (dirtyStatsIdsRef.current.size === 0) return
    const ids = Array.from(dirtyStatsIdsRef.current)
    dirtyStatsIdsRef.current.clear()
    const pk = myPubkeyRef.current
    setStatsByNoteId((prev) => {
      let changed = false
      const next = { ...prev }
      for (const id of ids) {
        const bucket = statsBucketsRef.current.get(id)
        if (!bucket) continue
        const computed = bucketToStats(bucket, pk)
        const old = prev[id]
        if (
          !old ||
          old.likes !== computed.likes ||
          old.likedByMe !== computed.likedByMe ||
          old.reposts !== computed.reposts ||
          old.repostedByMe !== computed.repostedByMe ||
          old.replies !== computed.replies ||
          old.zapSats !== computed.zapSats ||
          old.zapCount !== computed.zapCount ||
          old.zappedByMe !== computed.zappedByMe ||
          !sameZapBreakdown(old.zapBreakdown, computed.zapBreakdown)
        ) {
          next[id] = computed
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [])

  const scheduleStatsStateFlush = useCallback(() => {
    if (statsStateFlushTimerRef.current !== null) return
    statsStateFlushTimerRef.current = window.setTimeout(flushDirtyStats, 140)
  }, [flushDirtyStats])

  const getOrCreateBucket = useCallback((noteId: string): NoteStatsBucket => {
    let bucket = statsBucketsRef.current.get(noteId)
    if (!bucket) {
      bucket = createStatsBucket()
      statsBucketsRef.current.set(noteId, bucket)
    }
    return bucket
  }, [])

  // Batched profile loader (`ensureProfiles`)
  const flushProfileQueue = useCallback(() => {
    profileFlushTimerRef.current = null
    const batch = Array.from(profileQueueRef.current)
    profileQueueRef.current.clear()
    if (batch.length === 0) return

    const relays = profileRelaysRef.current
    for (let i = 0; i < batch.length; i += 80) {
      const chunk = batch.slice(i, i + 80)
      for (const pk of chunk) profileInFlightRef.current.add(pk)

      const foundByPk = new Map<string, AgoraProfile>()
      const flushedAtByPk = new Map<string, number>()
      let earlyFlushTimer: number | null = null
      let settled = false

      const flushFoundProfiles = () => {
        const toIngest: AgoraProfile[] = []
        for (const [pk, prof] of foundByPk.entries()) {
          const prevFlushed = flushedAtByPk.get(pk)
          if (prevFlushed === undefined || prof.updatedAt > prevFlushed) {
            flushedAtByPk.set(pk, prof.updatedAt)
            toIngest.push(prof)
          }
        }
        if (toIngest.length > 0) {
          ingestProfilesBatch(toIngest)
        }
      }

      let answered = 0
      const { promise } = queryOneShot(
        'prof',
        relays,
        [{ kinds: [KIND_AGORA_PROFILE], authors: chunk, limit: chunk.length * 2 }],
        {
          timeoutMs: 5000,
          targetEose: relays.length,
          onComplete: count => { answered = count },
          onEvent: (ev) => {
            const parsed = parseVerifiedProfileEvent(ev)
            if (!parsed) return
            const prev = foundByPk.get(parsed.pubkey)
            if (!prev || parsed.updatedAt > prev.updatedAt) {
              foundByPk.set(parsed.pubkey, parsed)
              if (!settled && earlyFlushTimer === null) {
                earlyFlushTimer = window.setTimeout(() => {
                  earlyFlushTimer = null
                  if (!settled) flushFoundProfiles()
                }, 100)
              }
            }
          },
        }
      )

      void promise.then(() => {
        settled = true
        if (earlyFlushTimer !== null) {
          window.clearTimeout(earlyFlushTimer)
          earlyFlushTimer = null
        }
        const nowMs = Date.now()
        flushFoundProfiles()
        for (const pk of chunk) {
          profileInFlightRef.current.delete(pk)
          if (answered > 0 && navigator.onLine !== false && pk !== myPubkeyRef.current && !foundByPk.has(pk) && !profilesRef.current[pk]) {
            profileNegativeRef.current.set(pk, nowMs)
          }
        }
      })
    }
  }, [ingestProfilesBatch, queryOneShot])

  const ensureProfiles = useCallback(
    (pubkeys: readonly string[], force = false) => {
      const nowMs = Date.now()
      let added = false
      for (const raw of pubkeys) {
        if (!isHex64(raw)) continue
        const pk = raw.toLowerCase()
        if (!force) {
          if (profilesRef.current[pk]) continue
          const negAt = profileNegativeRef.current.get(pk)
          if (negAt && nowMs - negAt < NEGATIVE_CACHE_TTL_MS) continue
        }
        if (profileInFlightRef.current.has(pk)) continue
        profileQueueRef.current.add(pk)
        added = true
      }
      if (added && profileFlushTimerRef.current === null) {
        profileFlushTimerRef.current = window.setTimeout(flushProfileQueue, 60)
      }
    },
    [flushProfileQueue]
  )

  // Batched on-demand note loader (`ensureNotes`)
  const flushNoteQueue = useCallback(() => {
    noteFlushTimerRef.current = null
    const batch = Array.from(noteQueueRef.current)
    noteQueueRef.current.clear()
    if (batch.length === 0) return

    const relays = socialRelaysRef.current
    for (let i = 0; i < batch.length; i += 50) {
      const chunk = batch.slice(i, i + 50)
      for (const id of chunk) noteInFlightRef.current.add(id)

      const found: AgoraNote[] = []
      const foundIds = new Set<string>()
      const { promise } = queryOneShot('notes', relays, [{ ids: chunk }], {
        timeoutMs: 3800,
        targetEose: Math.min(2, relays.length),
        onEvent: (ev) => {
          const parsed = parseAgoraNote(ev)
          if (!parsed || foundIds.has(parsed.id)) return
          foundIds.add(parsed.id)
          found.push(parsed)
        },
      })

      void promise.then(() => {
        const nowMs = Date.now()
        if (found.length > 0) {
          ingestNotesBatch(found)
          const authors = found.map((n) => n.pubkey)
          ensureProfiles(authors)

          // Materialize any NIP-18 empty-content reposts that were waiting on these notes
          const resolvedRepostItems: AgoraFeedItem[] = []
          for (const note of found) {
            const waiting = pendingRepostsByTargetRef.current.get(note.id)
            if (!waiting || waiting.length === 0) continue
            pendingRepostsByTargetRef.current.delete(note.id)
            if (blockedSetRef.current.has(note.pubkey)) continue
            for (const entry of waiting) {
              if (blockedSetRef.current.has(entry.repostedBy)) continue
              resolvedRepostItems.push({
                key: `repost:${entry.repostedBy}:${note.id}`,
                kind: 'repost',
                note,
                repostedBy: entry.repostedBy,
                repostedAt: entry.repostedAt,
                sortAt: entry.repostedAt,
              })
            }
          }
          if (resolvedRepostItems.length > 0) {
            setFollowingItems((prev) =>
              mergeFeedItems(prev, resolvedRepostItems, blockedSetRef.current)
            )
          }
        }
        for (const id of chunk) {
          noteInFlightRef.current.delete(id)
          if (!foundIds.has(id) && !notesRef.current[id]) {
            noteNegativeRef.current.set(id, nowMs)
          }
        }
      })
    }
  }, [ensureProfiles, ingestNotesBatch, queryOneShot])

  const ensureNotes = useCallback(
    (ids: readonly string[]) => {
      const nowMs = Date.now()
      let added = false
      for (const raw of ids) {
        if (!isHex64(raw)) continue
        const id = raw.toLowerCase()
        if (notesRef.current[id]) continue
        if (noteInFlightRef.current.has(id)) continue
        const negAt = noteNegativeRef.current.get(id)
        if (negAt && nowMs - negAt < NEGATIVE_CACHE_TTL_MS) continue
        noteQueueRef.current.add(id)
        added = true
      }
      if (added && noteFlushTimerRef.current === null) {
        noteFlushTimerRef.current = window.setTimeout(flushNoteQueue, 60)
      }
    },
    [flushNoteQueue]
  )

  // Batched engagement fetcher (`kind: 7`, `kind: 6`, `kind: 1` `#e`, `kind: 9735`)
  const flushStatsQueue = useCallback(() => {
    statsFetchTimerRef.current = null
    const batch = Array.from(statsQueueRef.current)
    statsQueueRef.current.clear()
    if (batch.length === 0) return

    const relays = socialRelaysRef.current
    const nowMs = Date.now()
    for (const id of batch) {
      statsFetchedAtRef.current.set(id, nowMs)
    }

    for (let i = 0; i < batch.length; i += 35) {
      const chunk = batch.slice(i, i + 35)
      const chunkSet = new Set(chunk)

      queryOneShot(
        'stats',
        relays,
        [
          {
            kinds: [KIND_AGORA_REACTION, KIND_AGORA_REPOST, KIND_AGORA_ZAP_RECEIPT],
            '#e': chunk,
            limit: 400,
          },
          {
            kinds: [KIND_AGORA_NOTE],
            '#e': chunk,
            limit: 200,
          },
        ],
        {
          timeoutMs: 4200,
          targetEose: Math.min(2, relays.length),
          onEvent: (ev) => {
            const pk = ev.pubkey.toLowerCase()
            if (ev.kind !== KIND_AGORA_ZAP_RECEIPT && blockedSetRef.current.has(pk)) return

            if (ev.kind === KIND_AGORA_REACTION) {
              if (ev.content.trim() === '-') return
              // Target event is the last 'e' tag per NIP-25
              let targetId: string | null = null
              for (let t = ev.tags.length - 1; t >= 0; t -= 1) {
                const tag = ev.tags[t]
                if (tag?.[0] === 'e' && isHex64(tag[1]) && chunkSet.has(tag[1].toLowerCase())) {
                  targetId = tag[1].toLowerCase()
                  break
                }
              }
              if (!targetId) return
              const bucket = getOrCreateBucket(targetId)
              if (pk === myPubkeyRef.current) {
                if (!bucket.myUnliked) {
                  bucket.likers.add(pk)
                  bucket.myLikeEventId = ev.id.toLowerCase()
                }
              } else {
                bucket.likers.add(pk)
              }
              dirtyStatsIdsRef.current.add(targetId)
              scheduleStatsStateFlush()
              return
            }

            if (ev.kind === KIND_AGORA_REPOST) {
              let targetId: string | null = null
              for (const tag of ev.tags) {
                if (tag?.[0] === 'e' && isHex64(tag[1]) && chunkSet.has(tag[1].toLowerCase())) {
                  targetId = tag[1].toLowerCase()
                  break
                }
              }
              if (!targetId) return
              const bucket = getOrCreateBucket(targetId)
              bucket.reposters.add(pk)
              dirtyStatsIdsRef.current.add(targetId)
              scheduleStatsStateFlush()
              return
            }

            if (ev.kind === KIND_AGORA_NOTE) {
              const parsed = parseAgoraNote(ev)
              if (!parsed || !parsed.isReply) return
              const targetId =
                parsed.replyToId && chunkSet.has(parsed.replyToId)
                  ? parsed.replyToId
                  : parsed.rootId && chunkSet.has(parsed.rootId)
                    ? parsed.rootId
                    : null
              if (!targetId) return
              const bucket = getOrCreateBucket(targetId)
              bucket.replyIds.add(parsed.id)
              dirtyStatsIdsRef.current.add(targetId)
              scheduleStatsStateFlush()
              return
            }

            if (ev.kind === KIND_AGORA_ZAP_RECEIPT) {
              const zap = parseZapReceipt(ev)
              if (!zap || !zap.targetEventId || !chunkSet.has(zap.targetEventId)) return
              if (zap.senderPubkey && blockedSetRef.current.has(zap.senderPubkey)) return
              const bucket = getOrCreateBucket(zap.targetEventId)
              if (bucket.zapReceipts.has(zap.id)) return
              bucket.zapReceipts.set(zap.id, {
                sats: zap.amountSats,
                byMe: zap.senderPubkey === myPubkeyRef.current,
                senderPubkey: zap.senderPubkey,
              })
              dirtyStatsIdsRef.current.add(zap.targetEventId)
              scheduleStatsStateFlush()
            }
          },
        }
      )
    }
  }, [getOrCreateBucket, queryOneShot, scheduleStatsStateFlush])

  const ensureStatsForNotes = useCallback(
    (noteIds: readonly string[], force = false) => {
      const nowMs = Date.now()
      let added = false
      for (const rawId of noteIds) {
        if (!isHex64(rawId)) continue
        const id = rawId.toLowerCase()
        if (!force) {
          const lastAt = statsFetchedAtRef.current.get(id)
          if (lastAt && nowMs - lastAt < STATS_FRESH_TTL_MS) continue
        }
        statsQueueRef.current.add(id)
        added = true
      }
      if (added && statsFetchTimerRef.current === null) {
        statsFetchTimerRef.current = window.setTimeout(flushStatsQueue, 120)
      }
    },
    [flushStatsQueue]
  )

  const warmDependenciesForNotes = useCallback(
    (notes: readonly AgoraNote[], extraPubkeys?: readonly string[]) => {
      const pks: string[] = extraPubkeys ? [...extraPubkeys] : []
      const quoteIds: string[] = []
      const ids: string[] = []
      for (const n of notes) {
        ids.push(n.id)
        pks.push(n.pubkey)
        for (const mp of n.mentionedPubkeys) pks.push(mp)
        for (const qid of n.quoteIds) quoteIds.push(qid)
      }
      if (pks.length > 0) ensureProfiles(pks)
      if (quoteIds.length > 0) ensureNotes(quoteIds)
      if (ids.length > 0) ensureStatsForNotes(ids)
    },
    [ensureNotes, ensureProfiles, ensureStatsForNotes]
  )

  // Debounced feed cache persistence (top 50 items per tab)
  useEffect(() => {
    if (!active || followingItems.length === 0) return
    if (followingCacheTimerRef.current !== null) {
      window.clearTimeout(followingCacheTimerRef.current)
    }
    followingCacheTimerRef.current = window.setTimeout(() => {
      followingCacheTimerRef.current = null
      saveCachedFeed('following', followingItems)
    }, 900)
    return () => {
      if (followingCacheTimerRef.current !== null) {
        window.clearTimeout(followingCacheTimerRef.current)
        followingCacheTimerRef.current = null
      }
    }
  }, [active, followingItems])

  useEffect(() => {
    if (!active || globalItems.length === 0) return
    if (globalCacheTimerRef.current !== null) {
      window.clearTimeout(globalCacheTimerRef.current)
    }
    globalCacheTimerRef.current = window.setTimeout(() => {
      globalCacheTimerRef.current = null
      saveCachedFeed('global', globalItems)
    }, 900)
    return () => {
      if (globalCacheTimerRef.current !== null) {
        window.clearTimeout(globalCacheTimerRef.current)
        globalCacheTimerRef.current = null
      }
    }
  }, [active, globalItems])

  // NIP-65 outbox relay batch fetcher & selector
  const ensureAuthorRelays = useCallback(
    (pubkeys: readonly string[]) => {
      const nowMs = Date.now()
      const missing: string[] = []
      const seen = new Set<string>()
      for (const raw of pubkeys) {
        if (!isHex64(raw)) continue
        const pk = raw.toLowerCase()
        if (seen.has(pk)) continue
        seen.add(pk)
        if (authorRelaysRef.current[pk]) continue
        if (authorRelayInFlightRef.current.has(pk)) continue
        const negAt = authorRelayNegativeRef.current.get(pk)
        if (negAt && nowMs - negAt < NEGATIVE_CACHE_TTL_MS) continue
        missing.push(pk)
        if (missing.length >= 60) break
      }
      if (missing.length === 0) return

      for (const pk of missing) authorRelayInFlightRef.current.add(pk)
      const relays = Array.from(new Set([...AGORA_PROFILE_RELAYS, ...socialRelaysRef.current])).slice(
        0,
        6
      )
      const bestByPk = new Map<string, AgoraNip65RelayList>()

      const { promise } = queryOneShot(
        'outbox',
        relays,
        [{ kinds: [KIND_AGORA_RELAY_LIST], authors: missing, limit: missing.length * 2 }],
        {
          timeoutMs: 3600,
          targetEose: Math.min(2, relays.length),
          onEvent: (ev) => {
            if (!verifyEventCached(ev)) return
            const parsed = parseNip65RelayList(ev)
            if (!parsed) return
            const pk = ev.pubkey.toLowerCase()
            const prev = bestByPk.get(pk)
            if (!prev || parsed.updatedAt > prev.updatedAt) {
              bestByPk.set(pk, parsed)
            }
          },
        }
      )

      void promise.then(() => {
        const doneMs = Date.now()
        if (bestByPk.size > 0) {
          setAuthorRelaysByPubkey((prev) => {
            const next = { ...prev }
            for (const [pk, list] of bestByPk.entries()) {
              if (!next[pk] || list.updatedAt >= next[pk].updatedAt) {
                next[pk] = list
              }
            }
            authorRelaysRef.current = next
            return next
          })
        }
        for (const pk of missing) {
          authorRelayInFlightRef.current.delete(pk)
          if (!bestByPk.has(pk) && !authorRelaysRef.current[pk]) {
            authorRelayNegativeRef.current.set(pk, doneMs)
          }
        }
      })
    },
    [queryOneShot]
  )

  const getOutboxRelaysForAuthors = useCallback(
    (pubkeys: readonly string[], maxExtra = 4): string[] => {
      const counts = new Map<string, number>()
      const baseRelays = socialRelaysRef.current
      const baseSet = new Set(baseRelays)
      for (const raw of pubkeys) {
        const pk = raw.toLowerCase()
        const list = authorRelaysRef.current[pk]
        if (!list) continue
        for (const url of list.write.slice(0, 3)) {
          if (baseSet.has(url)) continue
          counts.set(url, (counts.get(url) ?? 0) + 1)
        }
      }
      const extras = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxExtra)
        .map(([url]) => url)
      return Array.from(new Set([...baseRelays, ...extras])).slice(0, 10)
    },
    []
  )

  // Real NIP-05 lazy HTTPS verification
  const ensureNip05Verified = useCallback((pubkey: string, nip05?: string) => {
    if (!isHex64(pubkey)) return
    const pk = pubkey.toLowerCase()
    const cleanNip05 = nip05?.trim().toLowerCase() ?? ''
    if (!cleanNip05) return

    const checkKey = `${pk}:${cleanNip05}`
    if (nip05CheckedKeyByPubkeyRef.current.get(pk) === checkKey) return

    const cached = getCachedNip05Status(cleanNip05, pk)
    if (cached) {
      nip05CheckedKeyByPubkeyRef.current.set(pk, checkKey)
      setNip05StatusByPubkey((prev) => (prev[pk] === cached ? prev : { ...prev, [pk]: cached }))
      return
    }

    if (nip05InFlightRef.current.has(checkKey)) return
    nip05InFlightRef.current.add(checkKey)
    setNip05StatusByPubkey((prev) =>
      prev[pk] === 'verified' || prev[pk] === 'checking' ? prev : { ...prev, [pk]: 'checking' }
    )

    void verifyNip05Identifier(cleanNip05, pk).then((status) => {
      nip05InFlightRef.current.delete(checkKey)
      if (status === 'verified' || status === 'invalid') {
        nip05CheckedKeyByPubkeyRef.current.set(pk, checkKey)
      }
      setNip05StatusByPubkey((prev) => (prev[pk] === status ? prev : { ...prev, [pk]: status }))
    })
  }, [])

  // NIP-23 articles ingestion
  const ingestArticlesBatch = useCallback(
    (incoming: readonly AgoraArticle[]) => {
      if (incoming.length === 0) return
      let changed = false
      const next = { ...articlesByIdRef.current }
      // Deduplicate parameterized replaceable (pubkey + dTag) keeping newest createdAt
      const byCoord = new Map<string, AgoraArticle>()
      for (const existing of Object.values(next)) {
        byCoord.set(`${existing.pubkey}:${existing.dTag}`, existing)
      }
      const authorPks: string[] = []
      for (const art of incoming) {
        if (blockedSetRef.current.has(art.pubkey)) continue
        const coord = `${art.pubkey}:${art.dTag}`
        const prev = byCoord.get(coord)
        if (prev && prev.createdAt > art.createdAt) continue
        if (prev && prev.id === art.id) continue
        if (prev && prev.id !== art.id) {
          delete next[prev.id]
        }
        next[art.id] = art
        byCoord.set(coord, art)
        authorPks.push(art.pubkey)
        changed = true
      }
      if (!changed) return
      articlesByIdRef.current = next
      setArticlesById(next)
      if (authorPks.length > 0) ensureProfiles(authorPks)
    },
    [ensureProfiles]
  )

  // NIP-88 polls & vote responses ingestion
  const syncPollResultsForIds = useCallback((pollIds: readonly string[]) => {
    if (pollIds.length === 0) return
    const pk = myPubkeyRef.current
    setPollResultsById((prev) => {
      let changed = false
      const next = { ...prev }
      for (const id of pollIds) {
        const computed = buildPollResultsFromBucket(pollVotesRef.current.get(id), pk)
        const old = prev[id]
        if (
          !old ||
          old.totalVotes !== computed.totalVotes ||
          old.myOptionId !== computed.myOptionId ||
          JSON.stringify(old.countsByOption) !== JSON.stringify(computed.countsByOption)
        ) {
          next[id] = computed
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [])

  const fetchPollResponses = useCallback(
    (polls: readonly AgoraPoll[]) => {
      if (polls.length === 0) return
      const pollById = new Map<string, AgoraPoll>()
      for (const p of polls) pollById.set(p.id, p)
      const ids = Array.from(pollById.keys()).slice(0, 30)
      const relays = socialRelaysRef.current
      const touched = new Set<string>()

      const { promise } = queryOneShot(
        'poll-votes',
        relays,
        [{ kinds: [KIND_AGORA_POLL_RESPONSE], '#e': ids, limit: 300 }],
        {
          timeoutMs: 3600,
          targetEose: Math.min(2, relays.length),
          onEvent: (ev) => {
            if (!verifyEventCached(ev)) return
            const parsed = parseAgoraPollResponse(ev)
            if (!parsed || blockedSetRef.current.has(parsed.voterPubkey)) return
            const poll = pollById.get(parsed.pollId)
            if (!poll) return
            if (poll.endsAt && parsed.createdAt > poll.endsAt) return
            if (!poll.options.some((o) => o.id === parsed.optionId)) return

            let bucket = pollVotesRef.current.get(parsed.pollId)
            if (!bucket) {
              bucket = { votesByVoter: new Map() }
              pollVotesRef.current.set(parsed.pollId, bucket)
            }
            const existing = bucket.votesByVoter.get(parsed.voterPubkey)
            if (!existing || parsed.createdAt >= existing.createdAt) {
              bucket.votesByVoter.set(parsed.voterPubkey, {
                optionId: parsed.optionId,
                createdAt: parsed.createdAt,
              })
              touched.add(parsed.pollId)
            }
          },
        }
      )

      void promise.then(() => {
        if (touched.size > 0) {
          syncPollResultsForIds(Array.from(touched))
        }
      })
    },
    [queryOneShot, syncPollResultsForIds]
  )

  const ingestPollsBatch = useCallback(
    (incoming: readonly AgoraPoll[]) => {
      if (incoming.length === 0) return
      let changed = false
      const added: AgoraPoll[] = []
      const next = { ...pollsByIdRef.current }
      for (const poll of incoming) {
        if (blockedSetRef.current.has(poll.pubkey)) continue
        if (next[poll.id]) continue
        next[poll.id] = poll
        added.push(poll)
        changed = true
      }
      if (!changed) return
      pollsByIdRef.current = next
      setPollsById(next)
      ensureProfiles(added.map((p) => p.pubkey))
      fetchPollResponses(added)
    },
    [ensureProfiles, fetchPollResponses]
  )

  // Activate lazily when Agora is visited
  const activate = useCallback(() => {
    setActive(true)
  }, [])

  // Reset per-identity state & hydrate cached own notes/profile when master pubkey initializes or switches
  useEffect(() => {
    if (profileRetryTimerRef.current !== null) {
      window.clearTimeout(profileRetryTimerRef.current)
      profileRetryTimerRef.current = null
    }
    myFollowEventRef.current = null
    myBookmarkEventRef.current = null
    myMuteEventRef.current = null
    setFollowingPubkeys([])
    setMyNip65Relays(null)
    notifByIdRef.current.clear()
    setNotifications([])
    pendingItemsRef.current.clear()
    setPendingNewCount(0)
    navStackRef.current = []
    setNavStackDepth(0)
    setActiveArticleId(null)
    setActiveListIdState(null)
    discoveryWarmedRef.current = false

    if (ownNotesOwner.current !== myPubkey) {
      ownNotesRef.current = loadCachedOwnNotes(myPubkey)
      ownNotesOwner.current = myPubkey
    }
    const cachedOwn = ownNotesRef.current
    if (cachedOwn.length > 0) {
      setNotesById((prev) => {
        let changed = false
        const next = { ...prev }
        for (const note of cachedOwn) {
          if (!next[note.id]) {
            next[note.id] = note
            changed = true
          }
        }
        if (changed) {
          notesRef.current = next
        }
        return changed ? next : prev
      })
      const ownTopLevel: AgoraFeedItem[] = cachedOwn
        .filter((n) => !n.isReply)
        .map((note) => ({
          key: `note:${note.id}`,
          kind: 'note',
          note,
          sortAt: note.createdAt,
        }))
      if (ownTopLevel.length > 0) {
        setFollowingItems((prev) => mergeFeedItems(prev, ownTopLevel, blockedSetRef.current))
      }
    }

    const cachedOwnProfile = profilesRef.current[myPubkey]
    if (cachedOwnProfile) {
      onOwnProfileLoadedRef.current?.(
        cachedOwnProfile.rawJson ?? synthesizeProfileRawJson(cachedOwnProfile)
      )
    }
  }, [myPubkey])

  // 1. Bootstrap my own profile, follow list (kind:3), NIP-65 relays (kind:10002), bookmarks (kind:10003), mute list (kind:10000), & people lists (kind:30000)
  useEffect(() => {
    if (!active || !isHex64(myPubkey)) return

    const relays = Array.from(new Set([...AGORA_PROFILE_RELAYS, ...AGORA_SOCIAL_RELAYS]))
    let bestProfile: AgoraProfile | null = null
    let bestFollow: NostrEvent | null = null
    let bestNip65: AgoraNip65RelayList | null = null
    let bestBookmark: NostrEvent | null = null
    let bestMute: NostrEvent | null = null
    const bestPeopleListsByD = new Map<string, AgoraCustomList>()

    const { promise, cancel } = queryOneShot(
      'boot',
      relays,
      [
        {
          kinds: [
            KIND_AGORA_PROFILE,
            KIND_AGORA_FOLLOW_LIST,
            KIND_AGORA_RELAY_LIST,
            KIND_AGORA_BOOKMARK_LIST,
            KIND_AGORA_MUTE_LIST,
            KIND_AGORA_PEOPLE_LIST,
          ],
          authors: [myPubkey],
          limit: 40,
        },
      ],
      {
        timeoutMs: 4500,
        targetEose: Math.min(3, relays.length),
        onEvent: (ev) => {
          if (ev.pubkey.toLowerCase() !== myPubkey) return
          if (ev.kind === KIND_AGORA_PROFILE) {
            const p = parseVerifiedProfileEvent(ev)
            if (p && (!bestProfile || p.updatedAt > bestProfile.updatedAt)) {
              bestProfile = p
            }
          } else if (ev.kind === KIND_AGORA_FOLLOW_LIST) {
            if (!bestFollow || ev.created_at > bestFollow.created_at) {
              bestFollow = ev
            }
          } else if (ev.kind === KIND_AGORA_RELAY_LIST) {
            const parsed = parseNip65RelayList(ev)
            if (parsed && (!bestNip65 || parsed.updatedAt > bestNip65.updatedAt)) {
              bestNip65 = parsed
            }
          } else if (ev.kind === KIND_AGORA_BOOKMARK_LIST) {
            if (!bestBookmark || ev.created_at > bestBookmark.created_at) {
              bestBookmark = ev
            }
          } else if (ev.kind === KIND_AGORA_MUTE_LIST) {
            if (!bestMute || ev.created_at > bestMute.created_at) {
              bestMute = ev
            }
          } else if (ev.kind === KIND_AGORA_PEOPLE_LIST) {
            const parsedList = parsePeopleList(ev)
            if (!parsedList) return
            const prev = bestPeopleListsByD.get(parsedList.dTag)
            if (!prev || parsedList.updatedAt > prev.updatedAt) {
              bestPeopleListsByD.set(parsedList.dTag, parsedList)
            }
          }
        },
      }
    )

    let cancelled = false
    void promise.then(() => {
      if (cancelled) return
      if (bestProfile) {
        ingestProfilesBatch([bestProfile])
      }
      if (bestFollow) {
        myFollowEventRef.current = bestFollow
        const parsed = parseFollowList(bestFollow)
        if (parsed) {
          setFollowingPubkeys(parsed.pubkeys)
          ensureProfiles(parsed.pubkeys.slice(0, 60))
          ensureAuthorRelays(parsed.pubkeys.slice(0, 60))
        }
      }
      if (bestNip65) {
        const nip65 = bestNip65
        setMyNip65Relays(nip65)
        setAuthorRelaysByPubkey((prev) => {
          const existing = prev[myPubkey]
          if (existing && existing.updatedAt > nip65.updatedAt) return prev
          const next = { ...prev, [myPubkey]: nip65 }
          authorRelaysRef.current = next
          return next
        })
      }
      if (bestBookmark) {
        myBookmarkEventRef.current = bestBookmark
        const parsed = parseBookmarkList(bestBookmark)
        if (parsed) {
          const merged = Array.from(new Set([...parsed.noteIds, ...bookmarkedRef.current])).slice(
            0,
            MAX_CACHED_BOOKMARKS
          )
          setBookmarkedIds(merged)
          saveCachedBookmarks(merged)
        }
      }
      if (bestMute) {
        myMuteEventRef.current = bestMute
        const parsed = parseMuteList(bestMute)
        if (parsed && parsed.updatedAt >= muteListRef.current.updatedAt) {
          muteListRef.current = parsed
          setMuteList(parsed)
          saveCachedMuteList(parsed)
        }
      }
      if (bestPeopleListsByD.size > 0) {
        const mergedByD = new Map<string, AgoraCustomList>()
        for (const local of customListsRef.current) {
          mergedByD.set(local.dTag, local)
        }
        for (const remote of bestPeopleListsByD.values()) {
          const existing = mergedByD.get(remote.dTag)
          if (!existing || remote.updatedAt >= existing.updatedAt) {
            mergedByD.set(remote.dTag, remote)
          }
        }
        const mergedLists = Array.from(mergedByD.values()).sort(
          (a, b) => b.updatedAt - a.updatedAt
        )
        customListsRef.current = mergedLists
        setCustomLists(mergedLists)
        saveCachedCustomLists(mergedLists)
      }
    })

    return () => {
      cancelled = true
      cancel()
    }
  }, [active, myPubkey, queryOneShot, ingestProfilesBatch, ensureProfiles, ensureAuthorRelays])

  // Lightweight boot-time fetch of our own master `kind: 0` profile even before visiting Agora
  const bootSelfProfileFetchedForRef = useRef<string>('')
  useEffect(() => {
    if (!isHex64(myPubkey)) return
    if (bootSelfProfileFetchedForRef.current === myPubkey) return
    const timer = window.setTimeout(() => {
      bootSelfProfileFetchedForRef.current = myPubkey
      ensureProfiles([myPubkey], true)
    }, 350)
    return () => {
      window.clearTimeout(timer)
    }
  }, [myPubkey, ensureProfiles])

  // 2. Live notifications subscription while Agora is active
  useEffect(() => {
    if (!active || !isHex64(myPubkey)) return
    const relays = socialRelaysRef.current
    const subStartSec = Math.floor(Date.now() / 1000)
    const sinceSec = subStartSec - 7 * 86400
    let receivedEose = false
    let flushTimer: number | null = null

    const emitLiveAgoraNotif = (
      createdAtSec: number,
      input: Omit<NotifyAgoraInput, 'actorName'>,
      threadRootId?: string
    ) => {
      if (createdAtSec < subStartSec - 15) return
      if (!receivedEose && createdAtSec < subStartSec - 5) return
      const ml = muteListRef.current
      if (ml.pubkeys.includes(input.actorPubkey.toLowerCase())) return
      if (ml.threads.length > 0) {
        const candidates = [
          input.noteId?.toLowerCase(),
          threadRootId?.toLowerCase(),
          input.noteId ? notesRef.current[input.noteId.toLowerCase()]?.rootId : undefined,
          input.noteId ? notesRef.current[input.noteId.toLowerCase()]?.replyToId : undefined,
        ]
        if (candidates.some((cid) => cid && ml.threads.includes(cid))) return
      }
      const prof = profilesRef.current[input.actorPubkey]
      const actorName =
        prof?.displayName?.trim() ||
        prof?.name?.trim() ||
        `anon${input.actorPubkey.slice(-4)}`
      onNotifyAgoraRef.current?.({
        ...input,
        actorName,
      })
    }

    const flushNotifications = () => {
      flushTimer = null
      const blocked = blockedSetRef.current
      const list = Array.from(notifByIdRef.current.values())
        .filter((n) => !blocked.has(n.actorPubkey))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_NOTIFICATIONS)
      setNotifications(list)
    }

    const scheduleFlush = () => {
      if (flushTimer !== null) return
      flushTimer = window.setTimeout(flushNotifications, 150)
    }

    const unsub = relayPool.subscribe(
      `ag-notifs-${myPubkey.slice(0, 10)}`,
      relays,
      [
        {
          kinds: [
            KIND_AGORA_NOTE,
            KIND_AGORA_REPOST,
            KIND_AGORA_REACTION,
            KIND_AGORA_ZAP_RECEIPT,
          ],
          '#p': [myPubkey],
          since: sinceSec,
          limit: 90,
        },
      ],
      {
        onEose: () => {
          receivedEose = true
        },
        onEvent: (ev) => {
          const evId = ev.id.toLowerCase()
          if (notifByIdRef.current.has(evId)) return

          if (ev.kind === KIND_AGORA_ZAP_RECEIPT) {
            const zap = parseZapReceipt(ev)
            if (!zap || zap.recipientPubkey !== myPubkey) return
            const actor = zap.senderPubkey ?? ev.pubkey.toLowerCase()
            if (actor === myPubkey || blockedSetRef.current.has(actor)) return
            notifByIdRef.current.set(evId, {
              id: evId,
              kind: 'zap',
              actorPubkey: actor,
              createdAt: zap.createdAt,
              targetNoteId: zap.targetEventId,
              content: zap.comment,
              zapSats: zap.amountSats,
            })
            ensureProfiles([actor])
            if (zap.targetEventId) ensureNotes([zap.targetEventId])
            emitLiveAgoraNotif(zap.createdAt, {
              id: evId,
              kind: 'zap',
              actorPubkey: actor,
              noteId: zap.targetEventId,
              preview: zap.comment,
              sats: zap.amountSats,
            })
            scheduleFlush()
            return
          }

          const actor = ev.pubkey.toLowerCase()
          if (actor === myPubkey || blockedSetRef.current.has(actor)) return

          if (ev.kind === KIND_AGORA_NOTE) {
            const note = parseAgoraNote(ev)
            if (!note) return
            ingestNotesBatch([note])
            const targetId = note.replyToId ?? note.rootId
            notifByIdRef.current.set(evId, {
              id: evId,
              kind: note.isReply ? 'reply' : 'mention',
              actorPubkey: actor,
              createdAt: note.createdAt,
              noteId: note.id,
              targetNoteId: targetId,
              content: note.content.slice(0, 220),
            })
            ensureProfiles([actor])
            if (targetId) ensureNotes([targetId])
            emitLiveAgoraNotif(
              note.createdAt,
              {
                id: evId,
                kind: note.isReply ? 'reply' : note.quoteIds.length > 0 ? 'quote' : 'mention',
                actorPubkey: actor,
                noteId: note.id,
                preview: note.content.slice(0, 220),
              },
              note.rootId ?? targetId
            )
            scheduleFlush()
            return
          }

          if (ev.kind === KIND_AGORA_REPOST) {
            const repost = parseAgoraRepost(ev)
            if (!repost) return
            if (repost.embeddedNote) ingestNotesBatch([repost.embeddedNote])
            notifByIdRef.current.set(evId, {
              id: evId,
              kind: 'repost',
              actorPubkey: actor,
              createdAt: repost.repostedAt,
              targetNoteId: repost.targetNoteId,
            })
            ensureProfiles([actor])
            ensureNotes([repost.targetNoteId])
            emitLiveAgoraNotif(repost.repostedAt, {
              id: evId,
              kind: 'repost',
              actorPubkey: actor,
              noteId: repost.targetNoteId,
              preview: notesRef.current[repost.targetNoteId]?.content.slice(0, 120),
            })
            scheduleFlush()
            return
          }

          if (ev.kind === KIND_AGORA_REACTION) {
            if (ev.content.trim() === '-') return
            let targetId: string | undefined
            for (let i = ev.tags.length - 1; i >= 0; i -= 1) {
              if (ev.tags[i]?.[0] === 'e' && isHex64(ev.tags[i][1])) {
                targetId = ev.tags[i][1].toLowerCase()
                break
              }
            }
            notifByIdRef.current.set(evId, {
              id: evId,
              kind: 'like',
              actorPubkey: actor,
              createdAt: ev.created_at,
              targetNoteId: targetId,
              content: ev.content.trim().slice(0, 16) || '+',
            })
            ensureProfiles([actor])
            if (targetId) ensureNotes([targetId])
            emitLiveAgoraNotif(ev.created_at, {
              id: evId,
              kind: 'like',
              actorPubkey: actor,
              noteId: targetId,
              preview: targetId ? notesRef.current[targetId]?.content.slice(0, 120) : undefined,
            })
            scheduleFlush()
          }
        },
      }
    )

    return () => {
      unsub()
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer)
      }
    }
  }, [active, myPubkey, relayPool, ensureProfiles, ensureNotes, ingestNotesBatch])

  // 3. Active feed subscription (`following`, `global`, `trending`, `bookmarks`, `articles`)
  const followingKey = useMemo(
    () => followingPubkeys.slice(0, 250).join(','),
    [followingPubkeys]
  )

  const activeCustomList = useMemo(
    () => (activeListId ? customLists.find((l) => l.dTag === activeListId) ?? null : null),
    [activeListId, customLists]
  )

  const activeListPubkeysKey = useMemo(
    () => (activeCustomList ? activeCustomList.pubkeys.slice(0, 200).join(',') : ''),
    [activeCustomList]
  )

  useEffect(() => {
    if (!active) return
    if (activeListId) return

    pendingItemsRef.current.clear()
    setPendingNewCount(0)

    if (activeTab === 'notifications' || activeTab === 'discover') {
      setLoadingFeed(false)
      return
    }

    if (activeTab === 'bookmarks') {
      setLoadingFeed(false)
      if (bookmarkedRef.current.length > 0) {
        ensureNotes(bookmarkedRef.current)
        ensureStatsForNotes(bookmarkedRef.current)
      }
      return
    }

    const relays = socialRelaysRef.current

    if (activeTab === 'articles') {
      setLoadingFeed(true)
      const followed = followingRef.current.slice(0, 120)
      const articleRelays =
        followed.length > 0 ? getOutboxRelaysForAuthors(followed, 4) : relays
      const collected = new Map<string, AgoraArticle>()
      const filters: Filter[] = [{ kinds: [KIND_AGORA_ARTICLE], limit: 45 }]
      if (followed.length > 0) {
        filters.unshift({
          kinds: [KIND_AGORA_ARTICLE],
          authors: Array.from(new Set([...followed, myPubkeyRef.current])),
          limit: 40,
        })
      }

      const { promise, cancel } = queryOneShot('articles', articleRelays, filters, {
        timeoutMs: 4400,
        targetEose: Math.min(2, articleRelays.length),
        onEvent: (ev) => {
          if (!verifyEventCached(ev)) return
          const parsed = parseAgoraArticle(ev)
          if (!parsed || blockedSetRef.current.has(parsed.pubkey)) return
          const coord = `${parsed.pubkey}:${parsed.dTag}`
          const prev = collected.get(coord)
          if (!prev || parsed.createdAt > prev.createdAt) {
            collected.set(coord, parsed)
          }
        },
      })

      let cancelled = false
      void promise.then(() => {
        if (cancelled) return
        if (collected.size > 0) {
          ingestArticlesBatch(Array.from(collected.values()))
        }
        setLoadingFeed(false)
      })

      return () => {
        cancelled = true
        cancel()
      }
    }

    if (activeTab === 'trending') {
      setLoadingFeed(true)
      const sinceSec = Math.floor(Date.now() / 1000) - 24 * 3600
      const collected = new Map<string, AgoraNote>()
      const { promise, cancel } = queryOneShot(
        'trending',
        relays,
        [{ kinds: [KIND_AGORA_NOTE], since: sinceSec, limit: 100 }],
        {
          timeoutMs: 4200,
          targetEose: Math.min(3, relays.length),
          onEvent: (ev) => {
            const note = parseAgoraNote(ev)
            if (!note || note.isReply) return
            if (blockedSetRef.current.has(note.pubkey)) return
            if (deletedNoteIdsRef.current.has(note.id)) return
            if (!collected.has(note.id)) {
              collected.set(note.id, note)
            }
          },
        }
      )

      let cancelled = false
      void promise.then(() => {
        if (cancelled) return
        const notes = Array.from(collected.values())
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, 120)
        ingestNotesBatch(notes)
        setTrendingCandidates(notes)
        warmDependenciesForNotes(notes)
        setLoadingFeed(false)
      })

      return () => {
        cancelled = true
        cancel()
      }
    }

    // `following` or `global` live calm feed
    const myPk = myPubkeyRef.current
    const hasMyPk = isHex64(myPk)
    if (activeTab === 'following' && followingRef.current.length === 0) {
      // Background discovery warmup so Trending Hashtags & Suggested Voices populate for new users
      if (!discoveryWarmedRef.current) {
        discoveryWarmedRef.current = true
        const found: AgoraNote[] = []
        const seen = new Set<string>()
        const { promise } = queryOneShot(
          'discover-warm',
          relays,
          [{ kinds: [KIND_AGORA_NOTE], limit: 45 }],
          {
            timeoutMs: 3600,
            targetEose: Math.min(2, relays.length),
            onEvent: (ev) => {
              const note = parseAgoraNote(ev)
              if (!note || note.isReply || seen.has(note.id)) return
              if (blockedSetRef.current.has(note.pubkey)) return
              if (deletedNoteIdsRef.current.has(note.id)) return
              seen.add(note.id)
              found.push(note)
            },
          }
        )
        void promise.then(() => {
          if (found.length > 0) {
            ingestNotesBatch(found)
            warmDependenciesForNotes(found)
          }
        })
      }
      // Still subscribe to our own posts below — only bail when we have no valid pubkey
      if (!hasMyPk) {
        setLoadingFeed(false)
        return
      }
    }

    setLoadingFeed(true)
    setHasMoreByTab((prev) => ({ ...prev, [activeTab]: true }))

    const followedAuthors = followingRef.current.slice(0, 240)
    const authors =
      activeTab === 'following'
        ? Array.from(new Set([...followedAuthors, ...(hasMyPk ? [myPk] : [])]))
        : undefined

    const feedRelays =
      activeTab === 'following' && authors
        ? Array.from(
            new Set([...writeRelaysRef.current, ...getOutboxRelaysForAuthors(authors, 4)])
          ).slice(0, 10)
        : relays

    const filters: Filter[] =
      activeTab === 'following'
        ? followedAuthors.length === 0
          ? [{ kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST], authors: [myPk], limit: 25 }]
          : [
              { kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST], authors, limit: 70 },
              ...(hasMyPk
                ? [{ kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST], authors: [myPk], limit: 25 }]
                : []),
            ]
        : [{ kinds: [KIND_AGORA_NOTE], limit: 70 }]

    let initialHydrated = false
    let eoseCount = 0
    const targetEose = Math.max(1, Math.min(2, feedRelays.length))
    const backfillBuffer: AgoraFeedItem[] = []
    let backfillFlushTimer: number | null = null
    let topSortAt = 0

    const flushBackfill = () => {
      backfillFlushTimer = null
      if (backfillBuffer.length === 0) return
      const chunk = backfillBuffer.splice(0, backfillBuffer.length)
      const notes = chunk.map((i) => i.note)
      const extraPks = chunk
        .map((i) => i.repostedBy)
        .filter((pk): pk is string => Boolean(pk))
      ingestNotesBatch(notes)
      warmDependenciesForNotes(notes, extraPks)

      for (const item of chunk) {
        if (item.sortAt > topSortAt) topSortAt = item.sortAt
      }

      const setter = activeTab === 'following' ? setFollowingItems : setGlobalItems
      setter((prev) => mergeFeedItems(prev, chunk, blockedSetRef.current))
    }

    const markHydrated = () => {
      if (initialHydrated) return
      initialHydrated = true
      flushBackfill()
      setLoadingFeed(false)
    }

    const graceTimer = window.setTimeout(markHydrated, LIVE_BUFFER_GRACE_MS)

    const handleFeedItem = (item: AgoraFeedItem) => {
      if (deletedNoteIdsRef.current.has(item.note.id)) return
      if (blockedSetRef.current.has(item.note.pubkey)) return
      if (item.repostedBy && blockedSetRef.current.has(item.repostedBy)) return

      const isOwnPost =
        item.note.pubkey === myPubkeyRef.current || item.repostedBy === myPubkeyRef.current

      if (!initialHydrated || isOwnPost) {
        backfillBuffer.push(item)
        if (backfillFlushTimer === null) {
          backfillFlushTimer = window.setTimeout(flushBackfill, 110)
        }
        return
      }

      // Calm feed: buffer live arrivals newer than the top item so reading never jumps
      if (item.sortAt >= topSortAt - 5) {
        ingestNotesBatch([item.note])
        if (!pendingItemsRef.current.has(item.key)) {
          pendingItemsRef.current.set(item.key, item)
          setPendingNewCount(pendingItemsRef.current.size)
        }
      } else {
        backfillBuffer.push(item)
        if (backfillFlushTimer === null) {
          backfillFlushTimer = window.setTimeout(flushBackfill, 200)
        }
      }
    }

    const unsub = relayPool.subscribe(`ag-feed-${activeTab}`, feedRelays, filters, {
      onEvent: (ev) => {
        if (ev.kind === KIND_AGORA_NOTE) {
          const note = parseAgoraNote(ev)
          if (!note) return
          if (note.isReply) return
          if (deletedNoteIdsRef.current.has(note.id)) return
          handleFeedItem({
            key: `note:${note.id}`,
            kind: 'note',
            note,
            sortAt: note.createdAt,
          })
        } else if (ev.kind === KIND_AGORA_REPOST) {
          const repost = parseAgoraRepost(ev)
          if (!repost) return
          if (blockedSetRef.current.has(repost.repostedBy)) return
          if (deletedNoteIdsRef.current.has(repost.targetNoteId)) return
          const targetNote = repost.embeddedNote ?? notesRef.current[repost.targetNoteId]
          if (targetNote) {
            handleFeedItem({
              key: `repost:${repost.repostedBy}:${targetNote.id}`,
              kind: 'repost',
              note: targetNote,
              repostedBy: repost.repostedBy,
              repostedAt: repost.repostedAt,
              sortAt: repost.repostedAt,
            })
          } else {
            const existingList = pendingRepostsByTargetRef.current.get(repost.targetNoteId) ?? []
            if (!existingList.some((e) => e.repostedBy === repost.repostedBy)) {
              existingList.push({
                repostedBy: repost.repostedBy,
                repostedAt: repost.repostedAt,
              })
              pendingRepostsByTargetRef.current.set(repost.targetNoteId, existingList.slice(0, 6))
            }
            ensureNotes([repost.targetNoteId])
          }
        }
      },
      onEose: () => {
        eoseCount += 1
        if (eoseCount >= targetEose) {
          markHydrated()
        }
      },
    })

    return () => {
      window.clearTimeout(graceTimer)
      if (backfillFlushTimer !== null) window.clearTimeout(backfillFlushTimer)
      unsub()
    }
  }, [
    active,
    activeTab,
    activeListId,
    followingKey,
    myPubkey,
    myNip65Relays?.updatedAt,
    refreshNonce,
    relayPool,
    queryOneShot,
    ingestNotesBatch,
    ingestArticlesBatch,
    getOutboxRelaysForAuthors,
    warmDependenciesForNotes,
    ensureNotes,
    ensureStatsForNotes,
  ])

  // 3b. Custom NIP-51 People List feed loader
  useEffect(() => {
    if (!active || !activeListId) {
      setListFeedItems([])
      return
    }
    const list = customListsRef.current.find((l) => l.dTag === activeListId)
    if (!list || list.pubkeys.length === 0) {
      setListFeedItems([])
      setLoadingFeed(false)
      return
    }

    setLoadingFeed(true)
    const authors = list.pubkeys.slice(0, 200)
    ensureAuthorRelays(authors.slice(0, 60))
    const listRelays = getOutboxRelaysForAuthors(authors, 4)
    const collected: AgoraFeedItem[] = []
    const seenKeys = new Set<string>()

    const { promise, cancel } = queryOneShot(
      'list-feed',
      listRelays,
      [{ kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST], authors, limit: 75 }],
      {
        timeoutMs: 4200,
        targetEose: Math.min(2, listRelays.length),
        onEvent: (ev) => {
          if (ev.kind === KIND_AGORA_NOTE) {
            const note = parseAgoraNote(ev)
            if (!note || note.isReply) return
            if (blockedSetRef.current.has(note.pubkey) || deletedNoteIdsRef.current.has(note.id)) {
              return
            }
            const key = `note:${note.id}`
            if (seenKeys.has(key)) return
            seenKeys.add(key)
            collected.push({ key, kind: 'note', note, sortAt: note.createdAt })
          } else if (ev.kind === KIND_AGORA_REPOST) {
            const repost = parseAgoraRepost(ev)
            if (!repost || blockedSetRef.current.has(repost.repostedBy)) return
            if (deletedNoteIdsRef.current.has(repost.targetNoteId)) return
            const target = repost.embeddedNote ?? notesRef.current[repost.targetNoteId]
            if (!target || blockedSetRef.current.has(target.pubkey)) return
            const key = `repost:${repost.repostedBy}:${target.id}`
            if (seenKeys.has(key)) return
            seenKeys.add(key)
            collected.push({
              key,
              kind: 'repost',
              note: target,
              repostedBy: repost.repostedBy,
              repostedAt: repost.repostedAt,
              sortAt: repost.repostedAt,
            })
          }
        },
      }
    )

    let cancelled = false
    void promise.then(() => {
      if (cancelled) return
      if (collected.length > 0) {
        const notes = collected.map((i) => i.note)
        const extraPks = collected
          .map((i) => i.repostedBy)
          .filter((pk): pk is string => Boolean(pk))
        ingestNotesBatch(notes)
        warmDependenciesForNotes(notes, extraPks)
      }
      setListFeedItems(mergeFeedItems([], collected, blockedSetRef.current))
      setLoadingFeed(false)
    })

    return () => {
      cancelled = true
      cancel()
    }
  }, [
    active,
    activeListId,
    activeListPubkeysKey,
    refreshNonce,
    ensureAuthorRelays,
    getOutboxRelaysForAuthors,
    queryOneShot,
    ingestNotesBatch,
    warmDependenciesForNotes,
  ])

  // 3c. Active NIP-88 Polls loader (followed + global recent)
  useEffect(() => {
    if (!active) return
    const followed = followingRef.current.slice(0, 160)
    const pollRelays =
      followed.length > 0 ? getOutboxRelaysForAuthors(followed, 3) : socialRelaysRef.current
    const filters: Filter[] = [{ kinds: [KIND_AGORA_POLL], limit: 25 }]
    if (followed.length > 0) {
      filters.unshift({
        kinds: [KIND_AGORA_POLL],
        authors: Array.from(new Set([...followed, myPubkeyRef.current])),
        limit: 25,
      })
    }

    const found = new Map<string, AgoraPoll>()
    const { promise, cancel } = queryOneShot('polls', pollRelays, filters, {
      timeoutMs: 4200,
      targetEose: Math.min(2, pollRelays.length),
      onEvent: (ev) => {
        if (!verifyEventCached(ev)) return
        const parsed = parseAgoraPoll(ev)
        if (!parsed || blockedSetRef.current.has(parsed.pubkey)) return
        if (!found.has(parsed.id)) {
          found.set(parsed.id, parsed)
        }
      },
    })

    let cancelled = false
    void promise.then(() => {
      if (cancelled) return
      if (found.size > 0) {
        ingestPollsBatch(Array.from(found.values()))
      }
    })

    return () => {
      cancelled = true
      cancel()
    }
  }, [
    active,
    followingKey,
    refreshNonce,
    getOutboxRelaysForAuthors,
    queryOneShot,
    ingestPollsBatch,
  ])

  const setActiveTab = useCallback((tab: AgoraFeedTab) => {
    setActiveListIdState(null)
    setActiveTabState(tab)
    pendingItemsRef.current.clear()
    setPendingNewCount(0)
  }, [])

  const setActiveListId = useCallback((id: string | null) => {
    const clean = id?.trim() || null
    setActiveListIdState(clean)
    pendingItemsRef.current.clear()
    setPendingNewCount(0)
    if (
      clean &&
      (activeTabRef.current === 'notifications' ||
        activeTabRef.current === 'articles' ||
        activeTabRef.current === 'bookmarks')
    ) {
      setActiveTabState('following')
    }
  }, [])

  const flushPendingNotes = useCallback(() => {
    if (pendingItemsRef.current.size === 0) return
    const items = Array.from(pendingItemsRef.current.values())
    pendingItemsRef.current.clear()
    setPendingNewCount(0)

    const notes = items.map((i) => i.note)
    const extraPks = items.map((i) => i.repostedBy).filter((pk): pk is string => Boolean(pk))
    ingestNotesBatch(notes)
    warmDependenciesForNotes(notes, extraPks)

    const tab = activeTabRef.current
    if (tab === 'following') {
      setFollowingItems((prev) => mergeFeedItems(prev, items, blockedSetRef.current))
    } else if (tab === 'global') {
      setGlobalItems((prev) => mergeFeedItems(prev, items, blockedSetRef.current))
    }
  }, [ingestNotesBatch, warmDependenciesForNotes])

  const refresh = useCallback(() => {
    pendingItemsRef.current.clear()
    setPendingNewCount(0)
    setRefreshNonce((n) => n + 1)
  }, [])

  // Computed visible feedItems per active tab / custom list (with mutes, dedup & feedFilter)
  const feedItems = useMemo<AgoraFeedItem[]>(() => {
    // Depend on deletedVersion so NIP-09 deletions immediately reflect in memos
    void deletedVersion
    const deleted = deletedNoteIdsRef.current

    const applyFeedFilter = (items: AgoraFeedItem[]): AgoraFeedItem[] => {
      if (feedFilter === 'all') return items
      if (feedFilter === 'no-reposts') {
        return items.filter((item) => item.kind !== 'repost')
      }
      if (feedFilter === 'media') {
        return items.filter((item) => item.note.media.length > 0)
      }
      if (feedFilter === 'trusted') {
        if (!trustedSet) return items
        return items.filter(
          (item) => item.note.pubkey === myPubkey || trustedSet.has(item.note.pubkey)
        )
      }
      return items
    }

    if (activeListId && activeCustomList) {
      const memberSet = new Set(activeCustomList.pubkeys)
      const combined: AgoraFeedItem[] = [...listFeedItems]
      const seenKeys = new Set(combined.map((i) => i.key))
      for (const item of [...followingItems, ...globalItems]) {
        if (seenKeys.has(item.key)) continue
        const authorMatches =
          memberSet.has(item.note.pubkey) ||
          (item.repostedBy ? memberSet.has(item.repostedBy) : false)
        if (!authorMatches) continue
        seenKeys.add(item.key)
        combined.push(item)
      }
      const filtered = combined.filter(
        (item) =>
          !deleted.has(item.note.id) &&
          !blockedSet.has(item.note.pubkey) &&
          (!item.repostedBy || !blockedSet.has(item.repostedBy)) &&
          !doesNoteMatchMuteList(item.note, muteList)
      )
      return applyFeedFilter(deduplicateFeedItems(filtered))
    }

    if (activeTab === 'following') {
      const filtered = followingItems.filter(
        (item) =>
          !deleted.has(item.note.id) &&
          !blockedSet.has(item.note.pubkey) &&
          (!item.repostedBy || !blockedSet.has(item.repostedBy)) &&
          !doesNoteMatchMuteList(item.note, muteList)
      )
      return applyFeedFilter(deduplicateFeedItems(filtered))
    }
    if (activeTab === 'global') {
      const filtered = globalItems.filter(
        (item) =>
          !deleted.has(item.note.id) &&
          !blockedSet.has(item.note.pubkey) &&
          !doesNoteMatchMuteList(item.note, muteList)
      )
      return applyFeedFilter(deduplicateFeedItems(filtered))
    }
    if (activeTab === 'trending') {
      const nowSec = Math.floor(Date.now() / 1000)
      const items = trendingCandidates
        .filter(
          (note) =>
            !deleted.has(note.id) &&
            !blockedSet.has(note.pubkey) &&
            !doesNoteMatchMuteList(note, muteList)
        )
        .map((note) => ({
          note,
          score: computeTrendingScore(note, statsByNoteId[note.id], nowSec),
        }))
        .sort((a, b) => b.score - a.score || b.note.createdAt - a.note.createdAt)
        .map(({ note }) => ({
          key: `note:${note.id}`,
          kind: 'note' as const,
          note,
          sortAt: note.createdAt,
        }))
      return applyFeedFilter(items)
    }
    if (activeTab === 'bookmarks') {
      const items: AgoraFeedItem[] = []
      for (const id of bookmarkedIds) {
        if (deleted.has(id)) continue
        const note = notesById[id]
        if (!note || blockedSet.has(note.pubkey)) continue
        items.push({
          key: `note:${note.id}`,
          kind: 'note',
          note,
          sortAt: note.createdAt,
        })
      }
      return items
    }
    return []
  }, [
    deletedVersion,
    feedFilter,
    trustedSet,
    myPubkey,
    activeListId,
    activeCustomList,
    listFeedItems,
    activeTab,
    followingItems,
    globalItems,
    trendingCandidates,
    statsByNoteId,
    bookmarkedIds,
    notesById,
    blockedSet,
    muteList,
  ])

  const hasMore = activeListId ? false : Boolean(hasMoreByTab[activeTab])

  const loadMore = useCallback(async () => {
    if (activeListIdRef.current) return
    const tab = activeTabRef.current
    if (tab !== 'following' && tab !== 'global') return
    const current = tab === 'following' ? followingItems : globalItems
    if (current.length === 0 || loadingMore) return

    let oldestSortAt = current[0].sortAt
    for (const item of current) {
      if (item.sortAt < oldestSortAt) oldestSortAt = item.sortAt
    }
    if (oldestSortAt <= 1) {
      setHasMoreByTab((prev) => ({ ...prev, [tab]: false }))
      return
    }

    setLoadingMore(true)
    const myPk = myPubkeyRef.current
    const hasMyPk = isHex64(myPk)
    const followedAuthors = followingRef.current.slice(0, 240)
    const authors =
      tab === 'following'
        ? Array.from(new Set([...followedAuthors, ...(hasMyPk ? [myPk] : [])]))
        : undefined
    const relays =
      tab === 'following' && authors
        ? Array.from(
            new Set([...writeRelaysRef.current, ...getOutboxRelaysForAuthors(authors, 4)])
          ).slice(0, 10)
        : socialRelaysRef.current
    const until = oldestSortAt - 1
    const filters: Filter[] =
      tab === 'following'
        ? followedAuthors.length === 0 && hasMyPk
          ? [{ kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST], authors: [myPk], until, limit: 25 }]
          : [
              {
                kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST],
                authors,
                until,
                limit: 45,
              },
              ...(hasMyPk
                ? [
                    {
                      kinds: [KIND_AGORA_NOTE, KIND_AGORA_REPOST],
                      authors: [myPk],
                      until,
                      limit: 20,
                    },
                  ]
                : []),
            ]
        : [{ kinds: [KIND_AGORA_NOTE], until, limit: 45 }]

    const existingKeys = new Set(current.map((i) => i.key))
    const fetched: AgoraFeedItem[] = []
    const fetchedKeys = new Set<string>()

    const { promise } = queryOneShot('more', relays, filters, {
      timeoutMs: 4200,
      targetEose: Math.min(2, relays.length),
      onEvent: (ev) => {
        if (ev.kind === KIND_AGORA_NOTE) {
          const note = parseAgoraNote(ev)
          if (
            !note ||
            note.isReply ||
            blockedSetRef.current.has(note.pubkey) ||
            deletedNoteIdsRef.current.has(note.id)
          ) {
            return
          }
          const key = `note:${note.id}`
          if (existingKeys.has(key) || fetchedKeys.has(key)) return
          fetchedKeys.add(key)
          fetched.push({ key, kind: 'note', note, sortAt: note.createdAt })
        } else if (ev.kind === KIND_AGORA_REPOST) {
          const repost = parseAgoraRepost(ev)
          if (!repost || blockedSetRef.current.has(repost.repostedBy)) return
          if (deletedNoteIdsRef.current.has(repost.targetNoteId)) return
          const target = repost.embeddedNote ?? notesRef.current[repost.targetNoteId]
          if (!target || blockedSetRef.current.has(target.pubkey)) return
          const key = `repost:${repost.repostedBy}:${target.id}`
          if (existingKeys.has(key) || fetchedKeys.has(key)) return
          fetchedKeys.add(key)
          fetched.push({
            key,
            kind: 'repost',
            note: target,
            repostedBy: repost.repostedBy,
            repostedAt: repost.repostedAt,
            sortAt: repost.repostedAt,
          })
        }
      },
    })

    try {
      await promise
      if (fetched.length === 0) {
        setHasMoreByTab((prev) => ({ ...prev, [tab]: false }))
      } else {
        const notes = fetched.map((i) => i.note)
        const extraPks = fetched
          .map((i) => i.repostedBy)
          .filter((pk): pk is string => Boolean(pk))
        ingestNotesBatch(notes)
        warmDependenciesForNotes(notes, extraPks)
        const setter = tab === 'following' ? setFollowingItems : setGlobalItems
        setter((prev) =>
          mergeFeedItems(prev, fetched, blockedSetRef.current, Math.max(MAX_FEED_ITEMS, prev.length + 50))
        )
      }
    } finally {
      setLoadingMore(false)
    }
  }, [
    followingItems,
    globalItems,
    loadingMore,
    getOutboxRelaysForAuthors,
    queryOneShot,
    ingestNotesBatch,
    warmDependenciesForNotes,
  ])

  // Lookups
  const getProfile = useCallback((pubkey: string): AgoraProfile | null => {
    if (!pubkey) return null
    return profilesRef.current[pubkey.toLowerCase()] ?? null
  }, [])

  const getNote = useCallback((noteId: string): AgoraNote | null => {
    if (!noteId) return null
    return notesRef.current[noteId.toLowerCase()] ?? null
  }, [])

  const getNoteStats = useCallback(
    (noteId: string): AgoraNoteStats => {
      if (!noteId) return EMPTY_NOTE_STATS
      return statsByNoteId[noteId.toLowerCase()] ?? EMPTY_NOTE_STATS
    },
    [statsByNoteId]
  )

  const isFollowing = useCallback(
    (pubkey: string): boolean => followingSet.has(pubkey.toLowerCase()),
    [followingSet]
  )

  const isBookmarked = useCallback(
    (noteId: string): boolean => bookmarkedSet.has(noteId.toLowerCase()),
    [bookmarkedSet]
  )

  // Filtered notifications & unread counter (suppresses blocked pubkeys, muted pubkeys & muted threads)
  const visibleNotifications = useMemo(
    () =>
      notifications.filter((n) => {
        if (blockedSet.has(n.actorPubkey) || mutePubkeySet.has(n.actorPubkey)) return false
        if (muteThreadSet.size > 0) {
          if (n.targetNoteId && muteThreadSet.has(n.targetNoteId)) return false
          if (n.noteId && muteThreadSet.has(n.noteId)) return false
          const note = n.noteId ? notesById[n.noteId] : undefined
          if (note?.rootId && muteThreadSet.has(note.rootId)) return false
          if (note?.replyToId && muteThreadSet.has(note.replyToId)) return false
          const target = n.targetNoteId ? notesById[n.targetNoteId] : undefined
          if (target?.rootId && muteThreadSet.has(target.rootId)) return false
        }
        return true
      }),
    [notifications, blockedSet, mutePubkeySet, muteThreadSet, notesById]
  )

  const unreadNotificationCount = useMemo(() => {
    let count = 0
    for (const n of visibleNotifications) {
      if (n.createdAt > lastNotifReadAt) count += 1
    }
    return count
  }, [visibleNotifications, lastNotifReadAt])

  const markNotificationsRead = useCallback(() => {
    const nowSec = Math.floor(Date.now() / 1000)
    const newest = visibleNotifications[0]?.createdAt ?? 0
    const nextReadAt = Math.max(nowSec, newest)
    setLastNotifReadAt(nextReadAt)
    saveNotifReadAt(nextReadAt)
  }, [visibleNotifications])

  // Publishing & social mutations
  const publishNoteInternal = useCallback(
    async (
      content: string,
      opts?: AgoraPublishNoteOptions & { replyTo?: AgoraNote | null; quoteNote?: AgoraNote | null }
    ): Promise<AgoraActionResult> => {
      const hasMedia = Boolean(opts?.media && opts.media.length > 0)
      if (!content.trim() && !hasMedia && !opts?.quoteNote) {
        return { ok: false, publishedRelays: 0, error: 'Write a message or attach media first.' }
      }
      setPublishing(true)
      try {
        const relays = writeRelaysRef.current
        const template = buildAgoraNoteTemplate({
          content,
          replyTo: opts?.replyTo,
          quoteNote: opts?.quoteNote,
          media: opts?.media,
          contentWarning: opts?.contentWarning,
          hashtags: opts?.hashtags,
          relayHint: relays[0],
        })
        const signed = await signMasterEvent(template)
        const res = await relayPool.publish(relays, signed)
        const parsed = parseAgoraNote(signed)
        if (parsed) {
          ingestNotesBatch([parsed])
          if (!parsed.isReply) {
            const feedItem: AgoraFeedItem = {
              key: `note:${parsed.id}`,
              kind: 'note',
              note: parsed,
              sortAt: parsed.createdAt,
            }
            setFollowingItems((prev) => mergeFeedItems([feedItem], prev, blockedSetRef.current))
            setGlobalItems((prev) => mergeFeedItems([feedItem], prev, blockedSetRef.current))
            setProfileView((prev) => {
              if (!prev || prev.pubkey !== parsed.pubkey) return prev
              if (prev.posts.some((n) => n.id === parsed.id)) return prev
              return { ...prev, posts: [parsed, ...prev.posts] }
            })
          } else if (opts?.replyTo) {
            const bucket = getOrCreateBucket(opts.replyTo.id)
            bucket.replyIds.add(parsed.id)
            dirtyStatsIdsRef.current.add(opts.replyTo.id)
            flushDirtyStats()

            setThread((prev) => {
              if (!prev) return prev
              const matchesThread =
                prev.focusedNoteId === opts.replyTo!.id ||
                prev.rootNoteId === opts.replyTo!.id ||
                prev.rootNoteId === parsed.rootId
              if (!matchesThread) return prev
              if (prev.replies.some((r) => r.id === parsed.id)) return prev
              return {
                ...prev,
                replies: [...prev.replies, parsed].sort((a, b) => a.createdAt - b.createdAt),
              }
            })
            setProfileView((prev) => {
              if (!prev || prev.pubkey !== parsed.pubkey) return prev
              if (prev.replies.some((n) => n.id === parsed.id)) return prev
              return { ...prev, replies: [parsed, ...prev.replies] }
            })
          }
        }
        const ok = res.acceptedRelays.length > 0 || res.sentCount > 0
        if (ok) {
          const myPk = myPubkeyRef.current
          const myProf = profilesRef.current[myPk]
          const senderName =
            myProf?.displayName?.trim() ||
            myProf?.name?.trim() ||
            identityManager.getNickname() ||
            undefined
          const cleanPreview = content.trim().replace(/\s+/g, ' ').slice(0, 120)
          const replyAuthor = opts?.replyTo?.pubkey.toLowerCase()

          if (replyAuthor && replyAuthor !== myPk) {
            onNotifyPushPokeRef.current?.({
              recipientPubkeys: [replyAuthor],
              category: 'agora-reply',
              eventId: signed.id,
              noteId: signed.id,
              senderName,
              preview: cleanPreview || 'Replied to your post on Agora',
            })
          }

          const mentionTargets = new Set<string>()
          if (parsed) {
            for (const pk of parsed.mentionedPubkeys) {
              const lower = pk.toLowerCase()
              if (lower !== myPk && lower !== replyAuthor) mentionTargets.add(lower)
            }
          }
          if (opts?.quoteNote) {
            const quoteAuthor = opts.quoteNote.pubkey.toLowerCase()
            if (quoteAuthor !== myPk && quoteAuthor !== replyAuthor) {
              mentionTargets.add(quoteAuthor)
            }
          }
          if (mentionTargets.size > 0) {
            onNotifyPushPokeRef.current?.({
              recipientPubkeys: Array.from(mentionTargets),
              category: 'agora-mention',
              eventId: signed.id,
              noteId: signed.id,
              senderName,
              preview:
                cleanPreview ||
                (opts?.quoteNote ? 'Quoted your post on Agora' : 'Mentioned you on Agora'),
            })
          }
        }
        return {
          ok,
          eventId: signed.id,
          note: parsed ?? undefined,
          publishedRelays: res.acceptedRelays.length,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to publish note.'
        pushToastRef.current?.('error', 'Failed to publish note', msg)
        return { ok: false, publishedRelays: 0, error: msg }
      } finally {
        setPublishing(false)
      }
    },
    [flushDirtyStats, getOrCreateBucket, identityManager, ingestNotesBatch, relayPool, signMasterEvent]
  )

  const publishNote = useCallback(
    async (content: string, opts?: AgoraPublishNoteOptions): Promise<AgoraActionResult> =>
      await publishNoteInternal(content, opts),
    [publishNoteInternal]
  )

  const publishThread = useCallback(
    async (
      parts: Array<{ content: string; opts?: AgoraPublishNoteOptions }>
    ): Promise<AgoraActionResult> => {
      const validParts = parts
        .filter(
          (p) =>
            p.content.trim().length > 0 || Boolean(p.opts?.media && p.opts.media.length > 0)
        )
        .slice(0, 12)
      if (validParts.length === 0) {
        return { ok: false, publishedRelays: 0, error: 'Write at least one post in your thread.' }
      }

      const rootRes = await publishNoteInternal(validParts[0].content, validParts[0].opts)
      if (!rootRes.ok || !rootRes.note) {
        return rootRes
      }

      let prevNote: AgoraNote = rootRes.note
      for (let i = 1; i < validParts.length; i += 1) {
        const part = validParts[i]
        const stepRes = await publishNoteInternal(part.content, {
          ...part.opts,
          replyTo: prevNote,
        })
        if (!stepRes.ok || !stepRes.note) {
          return {
            ok: false,
            eventId: rootRes.eventId,
            note: rootRes.note,
            publishedRelays: rootRes.publishedRelays,
            error: stepRes.error ?? `Failed to publish thread part ${i + 1}.`,
          }
        }
        prevNote = stepRes.note
      }

      return rootRes
    },
    [publishNoteInternal]
  )

  const deleteNote = useCallback(
    async (noteId: string): Promise<AgoraActionResult> => {
      if (!isHex64(noteId)) {
        return { ok: false, publishedRelays: 0, error: 'Invalid note ID.' }
      }
      const id = noteId.toLowerCase()
      const existing = notesRef.current[id]
      if (existing && existing.pubkey.toLowerCase() !== myPubkeyRef.current) {
        return { ok: false, publishedRelays: 0, error: 'You can only delete your own notes.' }
      }

      setPublishing(true)
      try {
        const template = buildDeleteEventTemplate([id], 'Deleted by author')
        const signed = await signMasterEvent(template)
        const res = await relayPool.publish(writeRelaysRef.current, signed)

        deletedNoteIdsRef.current.add(id)
        setDeletedVersion((v) => v + 1)

        // Purge from dedicated own-notes persistence cache too
        const myPk = myPubkeyRef.current
        if (myPk && ownNotesRef.current.some((n) => n.id === id)) {
          ownNotesRef.current = ownNotesRef.current.filter((n) => n.id !== id)
          saveCachedOwnNotes(myPk, ownNotesRef.current)
        }

        // Purge immediately from all local feeds, caches, thread, and profile views
        if (notesRef.current[id]) {
          const nextNotes = { ...notesRef.current }
          delete nextNotes[id]
          notesRef.current = nextNotes
          setNotesById(nextNotes)
        }
        setFollowingItems((prev) => prev.filter((item) => item.note.id !== id))
        setGlobalItems((prev) => prev.filter((item) => item.note.id !== id))
        setListFeedItems((prev) => prev.filter((item) => item.note.id !== id))
        setTrendingCandidates((prev) => prev.filter((n) => n.id !== id))
        setSearchResults((prev) => prev.filter((n) => n.id !== id))
        setThread((prev) => {
          if (!prev) return prev
          if (prev.focusedNoteId === id) return null
          return {
            ...prev,
            ancestors: prev.ancestors.filter((n) => n.id !== id),
            replies: prev.replies.filter((n) => n.id !== id),
          }
        })
        setProfileView((prev) => {
          if (!prev) return prev
          return {
            ...prev,
            posts: prev.posts.filter((n) => n.id !== id),
            replies: prev.replies.filter((n) => n.id !== id),
            likes: prev.likes.filter((n) => n.id !== id),
          }
        })

        const ok = res.acceptedRelays.length > 0 || res.sentCount > 0
        return {
          ok,
          eventId: signed.id,
          publishedRelays: res.acceptedRelays.length,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to delete note.'
        pushToastRef.current?.('error', 'Delete failed', msg)
        return { ok: false, publishedRelays: 0, error: msg }
      } finally {
        setPublishing(false)
      }
    },
    [relayPool, signMasterEvent]
  )

  const replyToNote = useCallback(
    async (
      parentNote: AgoraNote,
      content: string,
      opts?: AgoraPublishNoteOptions
    ): Promise<AgoraActionResult> =>
      await publishNoteInternal(content, { ...opts, replyTo: parentNote }),
    [publishNoteInternal]
  )

  const quoteNote = useCallback(
    async (
      quotedNote: AgoraNote,
      content: string,
      opts?: AgoraPublishNoteOptions
    ): Promise<AgoraActionResult> =>
      await publishNoteInternal(content, { ...opts, quoteNote: quotedNote }),
    [publishNoteInternal]
  )

  const repostNote = useCallback(
    async (note: AgoraNote): Promise<AgoraActionResult> => {
      try {
        const relays = writeRelaysRef.current
        const bucket = getOrCreateBucket(note.id)
        bucket.reposters.add(myPubkeyRef.current)
        dirtyStatsIdsRef.current.add(note.id)
        flushDirtyStats()

        const template = buildRepostTemplate(note, relays[0])
        const signed = await signMasterEvent(template)
        const res = await relayPool.publish(relays, signed)
        const ok = res.acceptedRelays.length > 0 || res.sentCount > 0
        if (ok && note.pubkey.toLowerCase() !== myPubkeyRef.current) {
          const myProf = profilesRef.current[myPubkeyRef.current]
          const senderName =
            myProf?.displayName?.trim() ||
            myProf?.name?.trim() ||
            identityManager.getNickname() ||
            undefined
          onNotifyPushPokeRef.current?.({
            recipientPubkeys: [note.pubkey.toLowerCase()],
            category: 'agora-repost',
            eventId: signed.id,
            noteId: note.id,
            senderName,
            preview: note.content.trim().replace(/\s+/g, ' ').slice(0, 100) || undefined,
          })
        }
        return {
          ok,
          eventId: signed.id,
          publishedRelays: res.acceptedRelays.length,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to repost note.'
        pushToastRef.current?.('error', 'Repost failed', msg)
        return { ok: false, publishedRelays: 0, error: msg }
      }
    },
    [flushDirtyStats, getOrCreateBucket, identityManager, relayPool, signMasterEvent]
  )

  const toggleLike = useCallback(
    async (note: AgoraNote): Promise<boolean> => {
      const pk = myPubkeyRef.current
      const bucket = getOrCreateBucket(note.id)
      const currentlyLiked = !bucket.myUnliked && bucket.likers.has(pk)

      if (currentlyLiked) {
        bucket.likers.delete(pk)
        bucket.myUnliked = true
        dirtyStatsIdsRef.current.add(note.id)
        flushDirtyStats()

        const likeEvId = bucket.myLikeEventId
        bucket.myLikeEventId = undefined
        if (likeEvId) {
          try {
            const del = await signMasterEvent(buildDeletionTemplate(likeEvId, KIND_AGORA_REACTION))
            await relayPool.publish(writeRelaysRef.current, del)
          } catch {
            // Keep optimistic unlike even if relay ignores deletion
          }
        }
        return false
      }

      bucket.likers.add(pk)
      bucket.myUnliked = false
      dirtyStatsIdsRef.current.add(note.id)
      flushDirtyStats()

      try {
        const signed = await signMasterEvent(buildReactionLikeTemplate(note))
        bucket.myLikeEventId = signed.id.toLowerCase()
        await relayPool.publish(writeRelaysRef.current, signed)
        if (note.pubkey.toLowerCase() !== pk) {
          const myProf = profilesRef.current[pk]
          const senderName =
            myProf?.displayName?.trim() ||
            myProf?.name?.trim() ||
            identityManager.getNickname() ||
            undefined
          onNotifyPushPokeRef.current?.({
            recipientPubkeys: [note.pubkey.toLowerCase()],
            category: 'agora-like',
            eventId: signed.id,
            noteId: note.id,
            senderName,
            preview: note.content.trim().replace(/\s+/g, ' ').slice(0, 100) || undefined,
          })
        }
        return true
      } catch (err) {
        bucket.likers.delete(pk)
        dirtyStatsIdsRef.current.add(note.id)
        flushDirtyStats()
        const msg = err instanceof Error ? err.message : 'Could not sign reaction.'
        pushToastRef.current?.('error', 'Like failed', msg)
        return false
      }
    },
    [flushDirtyStats, getOrCreateBucket, identityManager, relayPool, signMasterEvent]
  )

  const toggleBookmark = useCallback(
    async (noteId: string): Promise<boolean> => {
      if (!isHex64(noteId)) return false
      const id = noteId.toLowerCase()
      const prev = bookmarkedRef.current
      const exists = prev.includes(id)
      const next = exists
        ? prev.filter((item) => item !== id)
        : [id, ...prev].slice(0, MAX_CACHED_BOOKMARKS)

      bookmarkedRef.current = next
      setBookmarkedIds(next)
      saveCachedBookmarks(next)

      try {
        const template = buildBookmarkListTemplate(next, myBookmarkEventRef.current)
        const signed = await signMasterEvent(template)
        myBookmarkEventRef.current = signed
        await relayPool.publish(writeRelaysRef.current, signed)
        return !exists
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Bookmark saved locally; relay publish failed.'
        pushToastRef.current?.('warning', 'Bookmark saved locally', msg)
        return !exists
      }
    },
    [relayPool, signMasterEvent]
  )

  const toggleFollow = useCallback(
    async (pubkey: string): Promise<boolean> => {
      if (!isHex64(pubkey)) return false
      const pk = pubkey.toLowerCase()
      if (pk === myPubkeyRef.current) return false

      const prev = followingRef.current
      const exists = prev.includes(pk)
      const next = exists ? prev.filter((item) => item !== pk) : [pk, ...prev]

      followingRef.current = next
      setFollowingPubkeys(next)

      try {
        const template = buildFollowListTemplate(next, myFollowEventRef.current)
        const signed = await signMasterEvent(template)
        myFollowEventRef.current = signed
        await relayPool.publish(writeRelaysRef.current, signed)
        if (!exists) {
          const myProf = profilesRef.current[myPubkeyRef.current]
          const senderName =
            myProf?.displayName?.trim() ||
            myProf?.name?.trim() ||
            identityManager.getNickname() ||
            undefined
          onNotifyPushPokeRef.current?.({
            recipientPubkeys: [pk],
            category: 'agora-follow',
            eventId: signed.id,
            senderName,
          })
        }
        return !exists
      } catch (err) {
        followingRef.current = prev
        setFollowingPubkeys(prev)
        const msg = err instanceof Error ? err.message : 'Could not update follow list.'
        pushToastRef.current?.('error', 'Follow update failed', msg)
        return exists
      }
    },
    [identityManager, relayPool, signMasterEvent]
  )

  const updateMyProfile = useCallback(
    async (draft: AgoraProfileDraft): Promise<AgoraActionResult> => {
      setPublishing(true)
      try {
        const existing = profilesRef.current[myPubkeyRef.current]
        const existingRaw = existing
          ? (existing.rawJson ?? synthesizeProfileRawJson(existing))
          : undefined
        const template = buildProfileMetadataTemplate(draft, existingRaw)
        const signed = await signMasterEvent(template)
        const relays = Array.from(new Set([...writeRelaysRef.current, ...AGORA_PROFILE_RELAYS]))
        const res = await relayPool.publish(relays, signed)
        const parsed = parseVerifiedProfileEvent(signed)
        if (parsed) {
          ingestProfilesBatch([parsed])
        }
        const ok = res.acceptedRelays.length > 0 || res.sentCount > 0
        if (ok) {
          const savedName = (draft.displayName?.trim() || draft.name?.trim() || '').slice(0, 32)
          if (savedName) {
            onProfileNameSavedRef.current?.(savedName)
          }
        }
        return {
          ok,
          eventId: signed.id,
          publishedRelays: res.acceptedRelays.length,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to update profile.'
        pushToastRef.current?.('error', 'Profile update failed', msg)
        return { ok: false, publishedRelays: 0, error: msg }
      } finally {
        setPublishing(false)
      }
    },
    [ingestProfilesBatch, relayPool, signMasterEvent]
  )

  const recordOptimisticZap = useCallback(
    (noteId: string, amountSats: number) => {
      if (!isHex64(noteId) || !Number.isFinite(amountSats) || amountSats <= 0) return
      const id = noteId.toLowerCase()
      const roundedSats = Math.round(amountSats)
      const bucket = getOrCreateBucket(id)
      bucket.optimisticZapSats += roundedSats
      bucket.optimisticZapCount += 1
      bucket.optimisticZappedByMe = true
      dirtyStatsIdsRef.current.add(id)
      flushDirtyStats()

      const targetNote = notesRef.current[id]
      if (targetNote && targetNote.pubkey.toLowerCase() !== myPubkeyRef.current) {
        const myProf = profilesRef.current[myPubkeyRef.current]
        const senderName =
          myProf?.displayName?.trim() ||
          myProf?.name?.trim() ||
          identityManager.getNickname() ||
          undefined
        onNotifyPushPokeRef.current?.({
          recipientPubkeys: [targetNote.pubkey.toLowerCase()],
          category: 'agora-zap',
          noteId: id,
          senderName,
          preview: `${roundedSats.toLocaleString()} sats`,
        })
      }
    },
    [flushDirtyStats, getOrCreateBucket, identityManager]
  )

  const uploadMedia = useCallback(
    async (
      file: File | Blob,
      opts?: { alt?: string; mime?: string }
    ): Promise<AgoraUploadedMedia> => {
      if (file.size <= 0) {
        throw new Error('Selected media file is empty.')
      }
      if (file.size > MAX_MEDIA_BLOB_BYTES) {
        throw new Error('Media attachment exceeds the 15 MiB limit.')
      }
      const mime = cleanMimeType(opts?.mime || file.type || 'image/jpeg')
      const kind: 'image' | 'video' | null = mime.startsWith('image/')
        ? 'image'
        : mime.startsWith('video/')
          ? 'video'
          : null
      if (!kind) {
        throw new Error('Only image and video uploads are supported on Agora.')
      }

      setUploadingMedia(true)
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const dim = kind === 'image' ? await detectImageDimensions(file) : undefined
        const servers =
          blossomServersRef.current.length > 0
            ? blossomServersRef.current
            : DEFAULT_BLOSSOM_SERVERS

        const uploaded = await uploadBlobToBlossom({
          bytes,
          mime,
          servers,
          signAuthEvent: signMasterEvent,
        })

        return {
          url: uploaded.url,
          kind,
          mime: uploaded.mime,
          sha256: uploaded.sha256,
          size: uploaded.size,
          alt: opts?.alt?.trim() ? opts.alt.trim().slice(0, 280) : undefined,
          dim,
        }
      } finally {
        setUploadingMedia(false)
      }
    },
    [signMasterEvent]
  )

  // NIP-51 Mute List mutations (`kind: 10000`)
  const persistAndPublishMuteList = useCallback(
    async (next: AgoraMuteList): Promise<boolean> => {
      muteListRef.current = next
      setMuteList(next)
      saveCachedMuteList(next)
      try {
        const template = buildMuteListTemplate(next, myMuteEventRef.current)
        const signed = await signMasterEvent(template)
        myMuteEventRef.current = signed
        await relayPool.publish(writeRelaysRef.current, signed)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Mute saved locally; relay publish failed.'
        pushToastRef.current?.('warning', 'Mute saved locally', msg)
        return true
      }
    },
    [relayPool, signMasterEvent]
  )

  const addMutedWord = useCallback(
    async (rawWord: string): Promise<boolean> => {
      const trimmed = rawWord.trim()
      if (!trimmed) return false
      const prev = muteListRef.current
      const nowSec = Math.floor(Date.now() / 1000)

      if (trimmed.startsWith('#')) {
        const cleanTag = trimmed.replace(/^#+/, '').trim().toLowerCase()
        if (!cleanTag) return false
        if (prev.hashtags.includes(cleanTag)) return true
        return await persistAndPublishMuteList({
          ...prev,
          hashtags: [cleanTag, ...prev.hashtags].slice(0, 200),
          updatedAt: nowSec,
        })
      }

      const cleanWord = trimmed.toLowerCase()
      if (prev.words.includes(cleanWord)) return true
      return await persistAndPublishMuteList({
        ...prev,
        words: [cleanWord, ...prev.words].slice(0, 200),
        updatedAt: nowSec,
      })
    },
    [persistAndPublishMuteList]
  )

  const removeMutedWord = useCallback(
    async (rawWord: string): Promise<boolean> => {
      const trimmed = rawWord.trim()
      if (!trimmed) return false
      const prev = muteListRef.current
      const nowSec = Math.floor(Date.now() / 1000)

      if (trimmed.startsWith('#')) {
        const cleanTag = trimmed.replace(/^#+/, '').trim().toLowerCase()
        const nextHashtags = prev.hashtags.filter((t) => t !== cleanTag)
        if (nextHashtags.length === prev.hashtags.length) return false
        return await persistAndPublishMuteList({
          ...prev,
          hashtags: nextHashtags,
          updatedAt: nowSec,
        })
      }

      const cleanWord = trimmed.toLowerCase()
      const nextWords = prev.words.filter((w) => w !== cleanWord)
      const nextHashtags = prev.hashtags.filter((t) => t !== cleanWord)
      if (nextWords.length === prev.words.length && nextHashtags.length === prev.hashtags.length) {
        return false
      }
      return await persistAndPublishMuteList({
        ...prev,
        words: nextWords,
        hashtags: nextHashtags,
        updatedAt: nowSec,
      })
    },
    [persistAndPublishMuteList]
  )

  const muteThread = useCallback(
    async (rootId: string): Promise<boolean> => {
      if (!isHex64(rootId)) return false
      const id = rootId.toLowerCase()
      const prev = muteListRef.current
      if (prev.threads.includes(id)) return true
      return await persistAndPublishMuteList({
        ...prev,
        threads: [id, ...prev.threads].slice(0, 200),
        updatedAt: Math.floor(Date.now() / 1000),
      })
    },
    [persistAndPublishMuteList]
  )

  const unmuteThread = useCallback(
    async (rootId: string): Promise<boolean> => {
      if (!isHex64(rootId)) return false
      const id = rootId.toLowerCase()
      const prev = muteListRef.current
      const nextThreads = prev.threads.filter((t) => t !== id)
      if (nextThreads.length === prev.threads.length) return false
      return await persistAndPublishMuteList({
        ...prev,
        threads: nextThreads,
        updatedAt: Math.floor(Date.now() / 1000),
      })
    },
    [persistAndPublishMuteList]
  )

  const isThreadMuted = useCallback(
    (rootId: string): boolean => {
      if (!rootId) return false
      return muteThreadSet.has(rootId.toLowerCase())
    },
    [muteThreadSet]
  )

  // NIP-51 Custom People Lists (`kind: 30000`)
  const createCustomList = useCallback(
    async (
      title: string,
      pubkeys: string[] = [],
      description?: string
    ): Promise<AgoraCustomList | null> => {
      const cleanTitle = title.trim().slice(0, 80)
      if (!cleanTitle) return null
      const cleanPubkeys = Array.from(
        new Set(pubkeys.filter((pk) => isHex64(pk)).map((pk) => pk.toLowerCase()))
      ).slice(0, 200)
      const cleanDesc = description?.trim().slice(0, 280) || undefined

      const existingDTags = new Set(customListsRef.current.map((l) => l.dTag))
      let dTag = slugifyListTitle(cleanTitle)
      while (existingDTags.has(dTag)) {
        dTag = slugifyListTitle(cleanTitle)
      }

      const nowSec = Math.floor(Date.now() / 1000)
      const draftList: AgoraCustomList = {
        id: `local:${dTag}`,
        dTag,
        title: cleanTitle,
        description: cleanDesc,
        pubkeys: cleanPubkeys,
        updatedAt: nowSec,
      }

      const nextLists = [draftList, ...customListsRef.current].slice(0, 50)
      customListsRef.current = nextLists
      setCustomLists(nextLists)
      saveCachedCustomLists(nextLists)

      try {
        const template = buildPeopleListTemplate(draftList)
        const signed = await signMasterEvent(template)
        await relayPool.publish(writeRelaysRef.current, signed)
        const finalized: AgoraCustomList = { ...draftList, id: signed.id.toLowerCase() }
        const withId = customListsRef.current.map((l) => (l.dTag === dTag ? finalized : l))
        customListsRef.current = withId
        setCustomLists(withId)
        saveCachedCustomLists(withId)
        return finalized
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'List saved locally; relay publish failed.'
        pushToastRef.current?.('warning', 'List saved locally', msg)
        return draftList
      }
    },
    [relayPool, signMasterEvent]
  )

  const updateCustomList = useCallback(
    async (
      dTag: string,
      patch: { title?: string; description?: string; pubkeys?: string[] }
    ): Promise<boolean> => {
      const existing = customListsRef.current.find((l) => l.dTag === dTag)
      if (!existing) return false

      const nextTitle =
        patch.title !== undefined ? patch.title.trim().slice(0, 80) || existing.title : existing.title
      const nextDesc =
        patch.description !== undefined
          ? patch.description.trim().slice(0, 280) || undefined
          : existing.description
      const nextPubkeys =
        patch.pubkeys !== undefined
          ? Array.from(
              new Set(patch.pubkeys.filter((pk) => isHex64(pk)).map((pk) => pk.toLowerCase()))
            ).slice(0, 200)
          : existing.pubkeys

      const updated: AgoraCustomList = {
        ...existing,
        title: nextTitle,
        description: nextDesc,
        pubkeys: nextPubkeys,
        updatedAt: Math.floor(Date.now() / 1000),
      }

      const nextLists = customListsRef.current.map((l) => (l.dTag === dTag ? updated : l))
      customListsRef.current = nextLists
      setCustomLists(nextLists)
      saveCachedCustomLists(nextLists)

      try {
        const template = buildPeopleListTemplate(updated)
        const signed = await signMasterEvent(template)
        await relayPool.publish(writeRelaysRef.current, signed)
        const finalized: AgoraCustomList = { ...updated, id: signed.id.toLowerCase() }
        const withId = customListsRef.current.map((l) => (l.dTag === dTag ? finalized : l))
        customListsRef.current = withId
        setCustomLists(withId)
        saveCachedCustomLists(withId)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'List updated locally; relay publish failed.'
        pushToastRef.current?.('warning', 'List updated locally', msg)
        return true
      }
    },
    [relayPool, signMasterEvent]
  )

  const deleteCustomList = useCallback(
    async (dTag: string): Promise<boolean> => {
      const existing = customListsRef.current.find((l) => l.dTag === dTag)
      if (!existing) return false

      const nextLists = customListsRef.current.filter((l) => l.dTag !== dTag)
      customListsRef.current = nextLists
      setCustomLists(nextLists)
      saveCachedCustomLists(nextLists)

      if (activeListIdRef.current === dTag) {
        setActiveListIdState(null)
        setListFeedItems([])
      }

      try {
        const tags: string[][] = [
          ['a', `${KIND_AGORA_PEOPLE_LIST}:${myPubkeyRef.current}:${dTag}`],
          ['k', String(KIND_AGORA_PEOPLE_LIST)],
        ]
        if (isHex64(existing.id)) {
          tags.push(['e', existing.id.toLowerCase()])
        }
        const delEvent = await signMasterEvent({
          kind: KIND_AGORA_DELETE,
          created_at: Math.floor(Date.now() / 1000),
          tags,
          content: '',
        })
        await relayPool.publish(writeRelaysRef.current, delEvent)
      } catch {
        // Keep local deletion even if relay ignores NIP-09 address deletion
      }
      return true
    },
    [relayPool, signMasterEvent]
  )

  // NIP-88 Native Polls (`kind: 1068` & `kind: 1018`)
  const publishPoll = useCallback(
    async (
      question: string,
      options: string[],
      durationSec?: number
    ): Promise<AgoraActionResult> => {
      const cleanQuestion = question.trim()
      const cleanOptions = options.map((o) => o.trim()).filter(Boolean).slice(0, 5)
      if (!cleanQuestion) {
        return { ok: false, publishedRelays: 0, error: 'Enter a poll question first.' }
      }
      if (cleanOptions.length < 2) {
        return { ok: false, publishedRelays: 0, error: 'Add at least two poll options.' }
      }

      setPublishing(true)
      try {
        const relays = writeRelaysRef.current
        const template = buildAgoraPollTemplate(cleanQuestion, cleanOptions, durationSec, relays[0])
        const signed = await signMasterEvent(template)
        const res = await relayPool.publish(relays, signed)
        const parsed = parseAgoraPoll(signed)
        if (parsed) {
          ingestPollsBatch([parsed])
        }
        const ok = res.acceptedRelays.length > 0 || res.sentCount > 0
        return {
          ok,
          eventId: signed.id,
          publishedRelays: res.acceptedRelays.length,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to publish poll.'
        pushToastRef.current?.('error', 'Poll failed', msg)
        return { ok: false, publishedRelays: 0, error: msg }
      } finally {
        setPublishing(false)
      }
    },
    [ingestPollsBatch, relayPool, signMasterEvent]
  )

  const votePoll = useCallback(
    async (poll: AgoraPoll, optionId: string): Promise<boolean> => {
      if (!poll.options.some((o) => o.id === optionId)) return false
      const nowSec = Math.floor(Date.now() / 1000)
      if (poll.endsAt && nowSec > poll.endsAt) {
        pushToastRef.current?.('info', 'Poll closed', 'This poll has already ended.')
        return false
      }

      const myPk = myPubkeyRef.current
      let bucket = pollVotesRef.current.get(poll.id)
      if (!bucket) {
        bucket = { votesByVoter: new Map() }
        pollVotesRef.current.set(poll.id, bucket)
      }
      const prevVote = bucket.votesByVoter.get(myPk)
      bucket.votesByVoter.set(myPk, { optionId, createdAt: nowSec })
      syncPollResultsForIds([poll.id])

      try {
        const template = buildAgoraPollResponseTemplate(poll, optionId)
        const signed = await signMasterEvent(template)
        const pollHintRelays: string[] = []
        for (const tag of poll.rawEvent.tags) {
          if (tag[0] === 'relay' && typeof tag[1] === 'string') {
            const clean = normalizeRelayUrl(tag[1])
            if (clean) pollHintRelays.push(clean)
          }
        }
        const relays = Array.from(new Set([...writeRelaysRef.current, ...pollHintRelays])).slice(
          0,
          8
        )
        await relayPool.publish(relays, signed)
        return true
      } catch (err) {
        if (prevVote) {
          bucket.votesByVoter.set(myPk, prevVote)
        } else {
          bucket.votesByVoter.delete(myPk)
        }
        syncPollResultsForIds([poll.id])
        const msg = err instanceof Error ? err.message : 'Could not publish vote.'
        pushToastRef.current?.('error', 'Vote failed', msg)
        return false
      }
    },
    [relayPool, signMasterEvent, syncPollResultsForIds]
  )

  // Navigation history stack helper
  const pushNavSnapshot = useCallback((nextEntry: AgoraNavStackEntry) => {
    let current: AgoraNavStackEntry | null = null
    if (activeArticleIdRef.current) {
      current = { kind: 'article', articleId: activeArticleIdRef.current }
    } else if (profileViewRef.current) {
      current = { kind: 'profile', pubkey: profileViewRef.current.pubkey }
    } else if (threadRef.current) {
      current = { kind: 'thread', noteId: threadRef.current.focusedNoteId }
    }
    if (!current) return
    const same =
      current.kind === nextEntry.kind &&
      ((current.kind === 'thread' &&
        nextEntry.kind === 'thread' &&
        current.noteId === nextEntry.noteId) ||
        (current.kind === 'profile' &&
          nextEntry.kind === 'profile' &&
          current.pubkey === nextEntry.pubkey) ||
        (current.kind === 'article' &&
          nextEntry.kind === 'article' &&
          current.articleId === nextEntry.articleId))
    if (same) return
    navStackRef.current = [...navStackRef.current.slice(-23), current]
    setNavStackDepth(navStackRef.current.length)
  }, [])

  // Thread Viewer (`openThread`, `openThreadById`, `closeThread`)
  const openThreadByIdInternal = useCallback(
    async (
      noteId: string,
      relayHints?: readonly string[],
      opts?: { skipPush?: boolean }
    ): Promise<void> => {
      if (!isHex64(noteId)) return
      const id = noteId.toLowerCase()
      if (!opts?.skipPush) {
        pushNavSnapshot({
          kind: 'thread',
          noteId: id,
          relayHints: relayHints ? Array.from(relayHints) : undefined,
        })
      }
      const gen = ++threadGenRef.current
      setActive(true)
      profileViewGenRef.current += 1
      if (profileRetryTimerRef.current !== null) {
        window.clearTimeout(profileRetryTimerRef.current)
        profileRetryTimerRef.current = null
      }
      setProfileView(null)
      setActiveArticleId(null)

      const rawCached = notesRef.current[id] ?? null
      const cached =
        rawCached &&
        !blockedSetRef.current.has(rawCached.pubkey) &&
        !deletedNoteIdsRef.current.has(rawCached.id)
          ? rawCached
          : null
      const initialRootId = cached?.rootId ?? id

      setThread({
        rootNoteId: initialRootId,
        focusedNoteId: id,
        ancestors: [],
        focusedNote: cached,
        replies: [],
        loading: true,
      })

      if (cached) {
        ensureAuthorRelays([cached.pubkey])
      }

      const relaySet = new Set<string>()
      if (relayHints) {
        for (const raw of relayHints) {
          const clean = normalizeRelayUrl(raw)
          if (clean) relaySet.add(clean)
        }
      }
      const outboxRelays = cached
        ? getOutboxRelaysForAuthors([cached.pubkey], 3)
        : socialRelaysRef.current
      for (const r of outboxRelays) relaySet.add(r)
      for (const r of AGORA_SOCIAL_RELAYS) relaySet.add(r)
      for (const r of AGORA_PROFILE_RELAYS) relaySet.add(r)
      const relays = Array.from(relaySet).slice(0, 12)

      let focused: AgoraNote | null = cached

      if (!focused) {
        let fetchedFocused: AgoraNote | null = null
        const { promise } = queryOneShot('thread-focus', relays, [{ ids: [id] }], {
          timeoutMs: 4200,
          targetEose: Math.min(2, relays.length),
          onEvent: (ev) => {
            if (!verifyEventCached(ev)) return
            const parsed = parseAgoraNote(ev)
            if (
              parsed &&
              parsed.id === id &&
              !blockedSetRef.current.has(parsed.pubkey) &&
              !deletedNoteIdsRef.current.has(parsed.id)
            ) {
              fetchedFocused = parsed
            }
          },
        })
        await promise
        if (threadGenRef.current !== gen) return
        if (fetchedFocused) {
          const resolvedNote: AgoraNote = fetchedFocused
          focused = resolvedNote
          ingestNotesBatch([resolvedNote])
          warmDependenciesForNotes([resolvedNote])
          ensureAuthorRelays([resolvedNote.pubkey])
          setThread((prev) =>
            prev && prev.focusedNoteId === id
              ? { ...prev, rootNoteId: resolvedNote.rootId ?? id, focusedNote: resolvedNote }
              : prev
          )
        }
      }

      const rootId = focused?.rootId ?? id
      const fetchIds = new Set<string>([rootId])
      if (focused?.replyToId) fetchIds.add(focused.replyToId)
      for (const existingId of Array.from(fetchIds)) {
        if (notesRef.current[existingId]) fetchIds.delete(existingId)
      }

      const replyTargets = Array.from(new Set([rootId, id]))
      const threadFilters: Filter[] = [
        { kinds: [KIND_AGORA_NOTE], '#e': replyTargets, limit: 160 },
      ]
      if (fetchIds.size > 0) {
        threadFilters.push({ ids: Array.from(fetchIds) })
      }

      const foundMap = new Map<string, AgoraNote>()
      if (focused && !blockedSetRef.current.has(focused.pubkey)) {
        foundMap.set(focused.id, focused)
      }
      for (const existing of Object.values(notesRef.current)) {
        if (blockedSetRef.current.has(existing.pubkey) || deletedNoteIdsRef.current.has(existing.id)) {
          continue
        }
        if (
          existing.id === rootId ||
          existing.id === focused?.replyToId ||
          existing.replyToId === id ||
          existing.rootId === rootId
        ) {
          foundMap.set(existing.id, existing)
        }
      }

      const treeRelays = focused
        ? Array.from(new Set([...relays, ...getOutboxRelaysForAuthors([focused.pubkey], 3)])).slice(
            0,
            12
          )
        : relays

      const { promise } = queryOneShot('thread-tree', treeRelays, threadFilters, {
        timeoutMs: 4200,
        targetEose: Math.min(2, treeRelays.length),
        onEvent: (ev) => {
          if (!verifyEventCached(ev)) return
          const parsed = parseAgoraNote(ev)
          if (!parsed) return
          if (blockedSetRef.current.has(parsed.pubkey) || deletedNoteIdsRef.current.has(parsed.id)) {
            return
          }
          foundMap.set(parsed.id, parsed)
        },
      })
      await promise
      if (threadGenRef.current !== gen) return

      const allFound = Array.from(foundMap.values())
      ingestNotesBatch(allFound)

      // Fetch any intermediate missing ancestor links (up to 2 extra hops)
      for (let hop = 0; hop < 2; hop += 1) {
        const extraMissing = new Set<string>()
        let probe = focused
        const walkGuard = new Set<string>()
        while (probe?.replyToId && !walkGuard.has(probe.replyToId) && walkGuard.size < 12) {
          walkGuard.add(probe.replyToId)
          const parent = foundMap.get(probe.replyToId) ?? notesRef.current[probe.replyToId]
          if (!parent) {
            extraMissing.add(probe.replyToId)
            break
          }
          probe = parent
        }
        if (extraMissing.size === 0) break
        const { promise: ancPromise } = queryOneShot(
          'thread-anc',
          treeRelays,
          [{ ids: Array.from(extraMissing) }],
          {
            timeoutMs: 2800,
            targetEose: 1,
            onEvent: (ev) => {
              if (!verifyEventCached(ev)) return
              const parsed = parseAgoraNote(ev)
              if (
                parsed &&
                !blockedSetRef.current.has(parsed.pubkey) &&
                !deletedNoteIdsRef.current.has(parsed.id)
              ) {
                foundMap.set(parsed.id, parsed)
              }
            },
          }
        )
        await ancPromise
        if (threadGenRef.current !== gen) return
        ingestNotesBatch(Array.from(foundMap.values()))
      }

      // Assemble ordered ancestor chain (root -> ... -> direct parent)
      const ancestors: AgoraNote[] = []
      const seenAnc = new Set<string>([id])
      let cursor = focused?.replyToId
      while (cursor && !seenAnc.has(cursor) && ancestors.length < 16) {
        seenAnc.add(cursor)
        const parent = foundMap.get(cursor) ?? notesRef.current[cursor]
        if (!parent) break
        if (!blockedSetRef.current.has(parent.pubkey) && !deletedNoteIdsRef.current.has(parent.id)) {
          ancestors.unshift(parent)
        }
        cursor = parent.replyToId
      }
      if (
        rootId !== id &&
        !seenAnc.has(rootId) &&
        (foundMap.has(rootId) || notesRef.current[rootId])
      ) {
        const rootNote = foundMap.get(rootId) ?? notesRef.current[rootId]
        if (
          rootNote &&
          !blockedSetRef.current.has(rootNote.pubkey) &&
          !deletedNoteIdsRef.current.has(rootNote.id)
        ) {
          ancestors.unshift(rootNote)
          seenAnc.add(rootId)
        }
      }

      // Collect full nested descendant reply subtree via BFS so buildThreadedReplyTree renders all levels
      const childrenByParent = new Map<string, AgoraNote[]>()
      for (const n of foundMap.values()) {
        if (n.id === id || seenAnc.has(n.id)) continue
        if (blockedSetRef.current.has(n.pubkey) || deletedNoteIdsRef.current.has(n.id)) continue
        const parentKey = n.replyToId ?? (n.rootId === id ? id : undefined)
        if (!parentKey) continue
        const arr = childrenByParent.get(parentKey)
        if (arr) arr.push(n)
        else childrenByParent.set(parentKey, [n])
      }
      const descendantIds = new Set<string>()
      const bfsQueue: string[] = [id]
      while (bfsQueue.length > 0 && descendantIds.size < 300) {
        const cur = bfsQueue.shift()!
        const kids = childrenByParent.get(cur)
        if (!kids) continue
        for (const kid of kids) {
          if (descendantIds.has(kid.id)) continue
          descendantIds.add(kid.id)
          bfsQueue.push(kid.id)
        }
      }
      if (rootId === id) {
        for (const n of foundMap.values()) {
          if (n.id === id || seenAnc.has(n.id)) continue
          if (blockedSetRef.current.has(n.pubkey) || deletedNoteIdsRef.current.has(n.id)) continue
          if (n.rootId === id) descendantIds.add(n.id)
        }
      }
      const replies = Array.from(descendantIds)
        .map((rid) => foundMap.get(rid)!)
        .sort((a, b) => a.createdAt - b.createdAt)

      warmDependenciesForNotes([...ancestors, ...(focused ? [focused] : []), ...replies])

      setThread({
        rootNoteId: rootId,
        focusedNoteId: id,
        ancestors,
        focusedNote: focused && !blockedSetRef.current.has(focused.pubkey) ? focused : null,
        replies,
        loading: false,
      })
    },
    [
      ensureAuthorRelays,
      getOutboxRelaysForAuthors,
      ingestNotesBatch,
      pushNavSnapshot,
      queryOneShot,
      warmDependenciesForNotes,
    ]
  )

  const openThreadById = useCallback(
    async (noteId: string, relayHints?: readonly string[]): Promise<void> => {
      await openThreadByIdInternal(noteId, relayHints)
    },
    [openThreadByIdInternal]
  )

  const openThread = useCallback(
    (noteId: string) => {
      void openThreadByIdInternal(noteId)
    },
    [openThreadByIdInternal]
  )

  const closeThread = useCallback(() => {
    threadGenRef.current += 1
    navStackRef.current = []
    setNavStackDepth(0)
    setThread(null)
  }, [])

  // Profile Viewer (`openProfile`, `setProfileTab`, `closeProfile`)
  const openProfileInternal = useCallback(
    (pubkey: string, opts?: { skipPush?: boolean }) => {
      if (!isHex64(pubkey)) return
      const pk = pubkey.toLowerCase()
      if (!opts?.skipPush) {
        pushNavSnapshot({ kind: 'profile', pubkey: pk })
      }
      const gen = ++profileViewGenRef.current
      if (profileRetryTimerRef.current !== null) {
        window.clearTimeout(profileRetryTimerRef.current)
        profileRetryTimerRef.current = null
      }
      setActive(true)
      threadGenRef.current += 1
      setThread(null)
      setActiveArticleId(null)

      const isSelfProfile = pk === myPubkeyRef.current

      // Seed immediately from cached notes (& dedicated own-notes cache for self) for instant paint
      const cachedMap = new Map<string, AgoraNote>()
      for (const n of Object.values(notesRef.current)) {
        if (n.pubkey === pk && !deletedNoteIdsRef.current.has(n.id)) {
          cachedMap.set(n.id, n)
        }
      }
      if (isSelfProfile) {
        for (const n of ownNotesRef.current) {
          if (n.pubkey === pk && !deletedNoteIdsRef.current.has(n.id)) {
            cachedMap.set(n.id, n)
          }
        }
      }
      const cachedAuthorNotes = Array.from(cachedMap.values()).sort(
        (a, b) => b.createdAt - a.createdAt
      )

      setProfileView({
        pubkey: pk,
        tab: 'posts',
        posts: cachedAuthorNotes.filter((n) => !n.isReply),
        replies: cachedAuthorNotes.filter((n) => n.isReply),
        likes: [],
        followingPubkeys: isSelfProfile ? followingRef.current : [],
        followerPubkeys: [],
        followsMe: false,
        loading: true,
      })

      ensureProfiles([pk], true)
      ensureAuthorRelays([pk])

      void (async () => {
        const relays = isSelfProfile
          ? Array.from(
              new Set([...writeRelaysRef.current, ...getOutboxRelaysForAuthors([pk], 3)])
            ).slice(0, 10)
          : getOutboxRelaysForAuthors([pk], 3)
        const noteMap = new Map<string, AgoraNote>()
        for (const n of cachedAuthorNotes) noteMap.set(n.id, n)

        let relayNoteCount = 0
        let bestFollowEv: NostrEvent | null = null
        const followerSet = new Set<string>()
        const likedOrder: string[] = []
        const likedSet = new Set<string>()

        const { promise } = queryOneShot(
          'prof-view',
          relays,
          [
            { kinds: [KIND_AGORA_NOTE], authors: [pk], limit: 80 },
            { kinds: [KIND_AGORA_FOLLOW_LIST], authors: [pk], limit: 2 },
            { kinds: [KIND_AGORA_FOLLOW_LIST], '#p': [pk], limit: 80 },
            { kinds: [KIND_AGORA_REACTION], authors: [pk], limit: 40 },
          ],
          {
            timeoutMs: 4200,
            targetEose: Math.min(2, relays.length),
            onEvent: (ev) => {
              const evAuthor = ev.pubkey.toLowerCase()
              if (ev.kind === KIND_AGORA_FOLLOW_LIST) {
                if (evAuthor === pk) {
                  if (!bestFollowEv || ev.created_at > bestFollowEv.created_at) {
                    bestFollowEv = ev
                  }
                } else if (!blockedSetRef.current.has(evAuthor)) {
                  const followsPk = ev.tags.some(
                    (t) => t[0] === 'p' && typeof t[1] === 'string' && t[1].toLowerCase() === pk
                  )
                  if (followsPk) {
                    followerSet.add(evAuthor)
                  }
                }
                return
              }
              if (evAuthor !== pk) return
              if (ev.kind === KIND_AGORA_NOTE) {
                const parsed = parseAgoraNote(ev)
                if (parsed && !deletedNoteIdsRef.current.has(parsed.id)) {
                  relayNoteCount += 1
                  noteMap.set(parsed.id, parsed)
                }
              } else if (ev.kind === KIND_AGORA_REACTION) {
                if (ev.content.trim() === '-') return
                for (let i = ev.tags.length - 1; i >= 0; i -= 1) {
                  if (ev.tags[i]?.[0] === 'e' && isHex64(ev.tags[i][1])) {
                    const id = ev.tags[i][1].toLowerCase()
                    if (!likedSet.has(id)) {
                      likedSet.add(id)
                      likedOrder.push(id)
                    }
                    break
                  }
                }
              }
            },
          }
        )

        await promise
        if (profileViewGenRef.current !== gen) return

        const allNotes = Array.from(noteMap.values()).sort((a, b) => b.createdAt - a.createdAt)
        ingestNotesBatch(allNotes)
        warmDependenciesForNotes(allNotes)

        const parsedFollows = bestFollowEv ? parseFollowList(bestFollowEv)?.pubkeys ?? [] : []
        const followerPubkeys = Array.from(followerSet).slice(0, 120)
        if (followerPubkeys.length > 0) {
          ensureProfiles(followerPubkeys.slice(0, 30))
        }
        if (parsedFollows.length > 0) {
          ensureProfiles(parsedFollows.slice(0, 30))
        }
        const followsMe = !isSelfProfile && parsedFollows.includes(myPubkeyRef.current)
        const posts = allNotes.filter((n) => !n.isReply)
        const replies = allNotes.filter((n) => n.isReply)

        // Fetch any missing liked notes (top 30)
        const targetLikeIds = likedOrder.slice(0, 30)
        const missingLikeIds = targetLikeIds.filter((id) => !notesRef.current[id])
        if (missingLikeIds.length > 0) {
          const likedFound: AgoraNote[] = []
          const { promise: likesPromise } = queryOneShot(
            'prof-likes',
            relays,
            [{ ids: missingLikeIds }],
            {
              timeoutMs: 3200,
              targetEose: Math.min(2, relays.length),
              onEvent: (ev) => {
                const parsed = parseAgoraNote(ev)
                if (
                  parsed &&
                  !blockedSetRef.current.has(parsed.pubkey) &&
                  !deletedNoteIdsRef.current.has(parsed.id)
                ) {
                  likedFound.push(parsed)
                }
              },
            }
          )
          await likesPromise
          if (profileViewGenRef.current !== gen) return
          if (likedFound.length > 0) {
            ingestNotesBatch(likedFound)
            warmDependenciesForNotes(likedFound)
          }
        }

        const likes: AgoraNote[] = []
        for (const id of targetLikeIds) {
          const n = notesRef.current[id]
          if (n && !blockedSetRef.current.has(n.pubkey) && !deletedNoteIdsRef.current.has(n.id)) {
            likes.push(n)
          }
        }

        setProfileView((prev) => {
          if (!prev || prev.pubkey !== pk) return prev
          return {
            ...prev,
            posts,
            replies,
            likes,
            followingPubkeys:
              parsedFollows.length > 0
                ? parsedFollows
                : isSelfProfile
                  ? followingRef.current
                  : prev.followingPubkeys,
            followerPubkeys,
            followsMe,
            loading: false,
          }
        })

        // If relays were cold/connecting on self-profile open and returned 0 notes, run one silent retry
        if (isSelfProfile && relayNoteCount === 0 && profileViewGenRef.current === gen) {
          if (profileRetryTimerRef.current !== null) {
            window.clearTimeout(profileRetryTimerRef.current)
          }
          profileRetryTimerRef.current = window.setTimeout(() => {
            profileRetryTimerRef.current = null
            if (profileViewGenRef.current !== gen) return
            const retryRelays = Array.from(
              new Set([...writeRelaysRef.current, ...getOutboxRelaysForAuthors([pk], 3)])
            ).slice(0, 10)
            const retryMap = new Map<string, AgoraNote>()
            const { promise: retryPromise } = queryOneShot(
              'prof-self-retry',
              retryRelays,
              [{ kinds: [KIND_AGORA_NOTE], authors: [pk], limit: 60 }],
              {
                timeoutMs: 4200,
                targetEose: Math.min(2, retryRelays.length),
                onEvent: (ev) => {
                  if (ev.kind !== KIND_AGORA_NOTE || ev.pubkey.toLowerCase() !== pk) return
                  const parsed = parseAgoraNote(ev)
                  if (parsed && !deletedNoteIdsRef.current.has(parsed.id)) {
                    retryMap.set(parsed.id, parsed)
                  }
                },
              }
            )
            void retryPromise.then(() => {
              if (profileViewGenRef.current !== gen || retryMap.size === 0) return
              const fresh = Array.from(retryMap.values()).sort(
                (a, b) => b.createdAt - a.createdAt
              )
              ingestNotesBatch(fresh)
              warmDependenciesForNotes(fresh)
              setProfileView((prev) => {
                if (!prev || prev.pubkey !== pk) return prev
                const mergedPosts = new Map<string, AgoraNote>()
                const mergedReplies = new Map<string, AgoraNote>()
                for (const n of prev.posts) mergedPosts.set(n.id, n)
                for (const n of prev.replies) mergedReplies.set(n.id, n)
                for (const n of fresh) {
                  if (n.isReply) mergedReplies.set(n.id, n)
                  else mergedPosts.set(n.id, n)
                }
                return {
                  ...prev,
                  posts: Array.from(mergedPosts.values()).sort(
                    (a, b) => b.createdAt - a.createdAt
                  ),
                  replies: Array.from(mergedReplies.values()).sort(
                    (a, b) => b.createdAt - a.createdAt
                  ),
                }
              })
            })
          }, 2800)
        }
      })()
    },
    [
      ensureAuthorRelays,
      ensureProfiles,
      getOutboxRelaysForAuthors,
      ingestNotesBatch,
      pushNavSnapshot,
      queryOneShot,
      warmDependenciesForNotes,
    ]
  )

  const openProfile = useCallback(
    (pubkey: string) => {
      openProfileInternal(pubkey)
    },
    [openProfileInternal]
  )

  const setProfileTab = useCallback((tab: AgoraProfileTab) => {
    setProfileView((prev) => (prev ? { ...prev, tab } : null))
  }, [])

  const closeProfile = useCallback(() => {
    profileViewGenRef.current += 1
    if (profileRetryTimerRef.current !== null) {
      window.clearTimeout(profileRetryTimerRef.current)
      profileRetryTimerRef.current = null
    }
    navStackRef.current = []
    setNavStackDepth(0)
    setProfileView(null)
  }, [])

  // Long-form Article Reader (`openArticle`, `closeArticle`)
  const openArticleInternal = useCallback(
    (articleId: string, opts?: { skipPush?: boolean }) => {
      const cleanId = articleId.trim().toLowerCase()
      if (!cleanId) return
      if (!opts?.skipPush) {
        pushNavSnapshot({ kind: 'article', articleId: cleanId })
      }
      setActive(true)
      threadGenRef.current += 1
      setThread(null)
      profileViewGenRef.current += 1
      if (profileRetryTimerRef.current !== null) {
        window.clearTimeout(profileRetryTimerRef.current)
        profileRetryTimerRef.current = null
      }
      setProfileView(null)
      setActiveArticleId(cleanId)
    },
    [pushNavSnapshot]
  )

  const openArticle = useCallback(
    (articleId: string) => {
      openArticleInternal(articleId)
    },
    [openArticleInternal]
  )

  const closeArticle = useCallback(() => {
    navStackRef.current = []
    setNavStackDepth(0)
    setActiveArticleId(null)
  }, [])

  // History-aware Back navigation across threads, profiles & articles
  const canNavigateBack = navStackDepth > 0

  const navigateBack = useCallback(() => {
    const stack = navStackRef.current
    if (stack.length > 0) {
      const prev = stack[stack.length - 1]
      navStackRef.current = stack.slice(0, -1)
      setNavStackDepth(navStackRef.current.length)
      if (prev.kind === 'thread') {
        void openThreadByIdInternal(prev.noteId, prev.relayHints, { skipPush: true })
      } else if (prev.kind === 'profile') {
        openProfileInternal(prev.pubkey, { skipPush: true })
      } else if (prev.kind === 'article') {
        openArticleInternal(prev.articleId, { skipPush: true })
      }
      return
    }
    // Empty stack: cleanly dismiss whichever overlay is currently open
    if (activeArticleIdRef.current) {
      setActiveArticleId(null)
    } else if (profileViewRef.current) {
      profileViewGenRef.current += 1
      setProfileView(null)
    } else if (threadRef.current) {
      threadGenRef.current += 1
      setThread(null)
    }
  }, [openArticleInternal, openProfileInternal, openThreadByIdInternal])

  // Search & Hashtag explorer
  const searchRequestRef = useRef<ReturnType<typeof queryOneShot> | null>(null)
  const cancelSearchRequest = useCallback(() => {
    searchRequestRef.current?.cancel()
    searchRequestRef.current = null
  }, [])

  const startSearchRequest = useCallback((...args: Parameters<typeof queryOneShot>) => {
    cancelSearchRequest()
    const request = queryOneShot(...args)
    searchRequestRef.current = request
    return request
  }, [cancelSearchRequest, queryOneShot])

  const clearSearch = useCallback(() => {
    cancelSearchRequest()
    setSearchQuery('')
    setActiveHashtag(null)
    setSearchResults((prev) => prev.length ? [] : prev)
    setSearchProfiles((prev) => prev.length ? [] : prev)
    setSearchLoading(false)
  }, [cancelSearchRequest])

  const selectHashtag = useCallback(
    (rawTag: string) => {
      const clean = normalizeHashtag(rawTag)
      if (!clean) return
      setSearchQuery('')
      setActiveHashtag(clean)
      setSearchProfiles([])
      setSearchLoading(true)

      // Immediate local matches for instant response
      const localMatches = Object.values(notesRef.current)
        .filter((n) => !blockedSetRef.current.has(n.pubkey) && n.hashtags.includes(clean))
        .sort((a, b) => b.createdAt - a.createdAt)
      setSearchResults(localMatches)

      const relays = socialRelaysRef.current
      const byId = new Map<string, AgoraNote>()
      for (const n of localMatches) byId.set(n.id, n)

      const request = startSearchRequest(
        'hashtag',
        relays,
        [{ kinds: [KIND_AGORA_NOTE], '#t': [clean], limit: 60 }],
        {
          timeoutMs: 4200,
          targetEose: Math.min(2, relays.length),
          onEvent: (ev) => {
            const note = parseAgoraNote(ev)
            if (!note || blockedSetRef.current.has(note.pubkey)) return
            byId.set(note.id, note)
          },
        }
      )

      void request.promise.then(() => {
        if (searchRequestRef.current !== request) return
        searchRequestRef.current = null
        const sorted = Array.from(byId.values())
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, 100)
        ingestNotesBatch(sorted)
        warmDependenciesForNotes(sorted)
        setSearchResults(sorted)
        setSearchLoading(false)
      })
    },
    [ingestNotesBatch, startSearchRequest, warmDependenciesForNotes]
  )

  const runSearch = useCallback(
    async (rawQuery: string): Promise<void> => {
      const trimmed = rawQuery.trim()
      if (!trimmed) {
        clearSearch()
        return
      }

      // Direct NIP-19 / hashtag / 64-hex jump handling
      const target = parseAgoraJumpTarget(trimmed)
      if (target) {
        if (target.kind === 'hashtag') {
          selectHashtag(target.tag)
          return
        }
        cancelSearchRequest()
        setSearchLoading(false)
        if (target.kind === 'note') {
          void openThreadById(target.eventId, target.relays)
          return
        }
        if (target.kind === 'profile') {
          if (isHex64(trimmed)) {
            // Raw 64-hex could be either a note ID or a pubkey — check cache & relays cleanly
            const lowerHex = trimmed.toLowerCase()
            if (notesRef.current[lowerHex]) {
              openThread(lowerHex)
              return
            }
            if (profilesRef.current[lowerHex]) {
              openProfile(lowerHex)
              return
            }
            let matchedNote: AgoraNote | null = null
            const request = startSearchRequest(
              'hex-probe',
              socialRelaysRef.current,
              [{ ids: [lowerHex], limit: 1 }],
              {
                timeoutMs: 2200,
                targetEose: 1,
                onEvent: (ev) => {
                  const parsed = parseAgoraNote(ev)
                  if (parsed) matchedNote = parsed
                },
              }
            )
            await request.promise
            if (searchRequestRef.current !== request) return
            searchRequestRef.current = null
            if (matchedNote) {
              ingestNotesBatch([matchedNote])
              openThread(lowerHex)
            } else {
              openProfile(lowerHex)
            }
            return
          }
          openProfile(target.pubkey)
          return
        }
      }

      const qLower = trimmed.toLowerCase()
      setActiveHashtag(null)
      setSearchQuery(trimmed)
      setSearchLoading(true)

      // Immediate local matches while NIP-50 search relays stream in
      const localNotes = Object.values(notesRef.current)
        .filter(
          (n) =>
            !blockedSetRef.current.has(n.pubkey) &&
            (n.content.toLowerCase().includes(qLower) ||
              n.hashtags.some((h) => h.includes(qLower)))
        )
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 60)

      const localProfs = Object.values(profilesRef.current)
        .filter(
          (p) =>
            !blockedSetRef.current.has(p.pubkey) &&
            ((p.name && p.name.toLowerCase().includes(qLower)) ||
              (p.displayName && p.displayName.toLowerCase().includes(qLower)) ||
              (p.nip05 && p.nip05.toLowerCase().includes(qLower)) ||
              (p.about && p.about.toLowerCase().includes(qLower)))
        )
        .slice(0, 20)

      setSearchResults(localNotes)
      setSearchProfiles(localProfs)

      const noteMap = new Map<string, AgoraNote>()
      for (const n of localNotes) noteMap.set(n.id, n)
      const profMap = new Map<string, AgoraProfile>()
      for (const p of localProfs) profMap.set(p.pubkey, p)

      const request = startSearchRequest(
        'search',
        AGORA_SEARCH_RELAYS,
        [
          { kinds: [KIND_AGORA_NOTE], search: trimmed, limit: 45 },
          { kinds: [KIND_AGORA_PROFILE], search: trimmed, limit: 20 },
        ],
        {
          timeoutMs: 4500,
          targetEose: Math.min(2, AGORA_SEARCH_RELAYS.length),
          onEvent: (ev) => {
            if (blockedSetRef.current.has(ev.pubkey.toLowerCase())) return
            if (ev.kind === KIND_AGORA_NOTE) {
              const parsed = parseAgoraNote(ev)
              if (parsed) noteMap.set(parsed.id, parsed)
            } else if (ev.kind === KIND_AGORA_PROFILE) {
              const parsed = parseVerifiedProfileEvent(ev)
              if (parsed) {
                const prev = profMap.get(parsed.pubkey)
                if (!prev || parsed.updatedAt > prev.updatedAt) {
                  profMap.set(parsed.pubkey, parsed)
                }
              }
            }
          },
        }
      )

      await request.promise
      if (searchRequestRef.current !== request) return
      searchRequestRef.current = null

      const finalNotes = Array.from(noteMap.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 80)
      const finalProfs = Array.from(profMap.values()).slice(0, 24)

      ingestNotesBatch(finalNotes)
      ingestProfilesBatch(finalProfs)
      warmDependenciesForNotes(finalNotes)
      setSearchResults(finalNotes)
      setSearchProfiles(finalProfs)
      setSearchLoading(false)
    },
    [
      cancelSearchRequest,
      clearSearch,
      ingestNotesBatch,
      ingestProfilesBatch,
      openProfile,
      openThread,
      openThreadById,
      selectHashtag,
      startSearchRequest,
      warmDependenciesForNotes,
    ]
  )

  const hideTrendingTopic = useCallback((tag: string) => {
    const clean = normalizeHashtag(tag) ?? tag.trim().replace(/^#+/, '').toLowerCase()
    if (!clean) return
    setHiddenTrendingTopics((prev) => {
      if (prev.includes(clean)) return prev
      const next = [clean, ...prev].slice(0, 200)
      saveHiddenTrendingTopics(next)
      return next
    })
  }, [])

  const unhideTrendingTopic = useCallback((tag: string) => {
    const clean = normalizeHashtag(tag) ?? tag.trim().replace(/^#+/, '').toLowerCase()
    if (!clean) return
    setHiddenTrendingTopics((prev) => {
      const next = prev.filter((item) => item !== clean)
      if (next.length === prev.length) return prev
      saveHiddenTrendingTopics(next)
      return next
    })
  }, [])

  const clearHiddenTrendingTopics = useCallback(() => {
    setHiddenTrendingTopics((prev) => {
      if (prev.length === 0) return prev
      saveHiddenTrendingTopics([])
      return []
    })
  }, [])

  // Live computed Trending Hashtags (top 10, excluding user-hidden topics)
  const trendingHashtags = useMemo<AgoraTrendingHashtag[]>(() => {
    const counts = new Map<string, number>()
    for (const note of Object.values(notesById)) {
      if (blockedSet.has(note.pubkey)) continue
      for (const tag of note.hashtags) {
        const slug = tag.trim().replace(/^#+/, '').toLowerCase()
        if (slug.length < 2 || slug.length > 32 || /^\d+$/.test(slug)) continue
        if (hiddenTrendingSet.has(slug)) continue
        counts.set(slug, (counts.get(slug) ?? 0) + 1)
      }
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
      .slice(0, 10)
  }, [notesById, blockedSet, hiddenTrendingSet])

  // Live computed Suggested Voices (active unfollowed authors with rich profiles)
  const suggestedProfiles = useMemo<AgoraProfile[]>(() => {
    const activityScore = new Map<string, number>()
    for (const note of Object.values(notesById)) {
      if (
        note.pubkey === myPubkey ||
        blockedSet.has(note.pubkey) ||
        followingSet.has(note.pubkey)
      ) {
        continue
      }
      const stats = statsByNoteId[note.id]
      const boost = 1 + (stats ? Math.min(20, stats.likes + stats.reposts * 2) * 0.25 : 0)
      activityScore.set(note.pubkey, (activityScore.get(note.pubkey) ?? 0) + boost)
    }

    const candidates: Array<{ profile: AgoraProfile; score: number }> = []
    for (const profile of Object.values(profilesByPubkey)) {
      if (
        profile.pubkey === myPubkey ||
        blockedSet.has(profile.pubkey) ||
        followingSet.has(profile.pubkey)
      ) {
        continue
      }
      const hasName = Boolean(profile.displayName || profile.name)
      const hasRichMeta = Boolean(profile.picture || profile.about || profile.nip05)
      if (!hasName || !hasRichMeta) continue
      const score =
        (activityScore.get(profile.pubkey) ?? 0) +
        (profile.picture ? 2 : 0) +
        (profile.about ? 1.5 : 0) +
        (profile.nip05 ? 1 : 0) +
        (profile.lud16 ? 0.5 : 0)
      candidates.push({ profile, score })
    }

    return candidates
      .sort((a, b) => b.score - a.score || b.profile.updatedAt - a.profile.updatedAt)
      .slice(0, 12)
      .map((c) => c.profile)
  }, [notesById, profilesByPubkey, statsByNoteId, myPubkey, blockedSet, followingSet])

  // Panic Wipe / complete reset
  const resetAll = useCallback(() => {
    for (const cancel of Array.from(activeCancelsRef.current)) {
      cancel()
    }
    activeCancelsRef.current.clear()

    if (profilePersistTimerRef.current !== null) {
      window.clearTimeout(profilePersistTimerRef.current)
      profilePersistTimerRef.current = null
    }
    if (profileFlushTimerRef.current !== null) {
      window.clearTimeout(profileFlushTimerRef.current)
      profileFlushTimerRef.current = null
    }
    if (noteFlushTimerRef.current !== null) {
      window.clearTimeout(noteFlushTimerRef.current)
      noteFlushTimerRef.current = null
    }
    if (statsFetchTimerRef.current !== null) {
      window.clearTimeout(statsFetchTimerRef.current)
      statsFetchTimerRef.current = null
    }
    if (statsStateFlushTimerRef.current !== null) {
      window.clearTimeout(statsStateFlushTimerRef.current)
      statsStateFlushTimerRef.current = null
    }
    if (followingCacheTimerRef.current !== null) {
      window.clearTimeout(followingCacheTimerRef.current)
      followingCacheTimerRef.current = null
    }
    if (globalCacheTimerRef.current !== null) {
      window.clearTimeout(globalCacheTimerRef.current)
      globalCacheTimerRef.current = null
    }
    if (profileRetryTimerRef.current !== null) {
      window.clearTimeout(profileRetryTimerRef.current)
      profileRetryTimerRef.current = null
    }

    ownNotesRef.current = []
    pendingItemsRef.current.clear()
    bootSelfProfileFetchedForRef.current = ''
    profileTouchedAtRef.current.clear()
    profileQueueRef.current.clear()
    profileInFlightRef.current.clear()
    profileNegativeRef.current.clear()
    noteQueueRef.current.clear()
    noteInFlightRef.current.clear()
    noteNegativeRef.current.clear()
    pendingRepostsByTargetRef.current.clear()
    statsQueueRef.current.clear()
    statsFetchedAtRef.current.clear()
    statsBucketsRef.current.clear()
    dirtyStatsIdsRef.current.clear()
    authorRelayInFlightRef.current.clear()
    authorRelayNegativeRef.current.clear()
    nip05CheckedKeyByPubkeyRef.current.clear()
    nip05InFlightRef.current.clear()
    pollVotesRef.current.clear()
    deletedNoteIdsRef.current.clear()
    navStackRef.current = []
    notifByIdRef.current.clear()
    myFollowEventRef.current = null
    myBookmarkEventRef.current = null
    myMuteEventRef.current = null
    discoveryWarmedRef.current = false
    threadGenRef.current += 1
    profileViewGenRef.current += 1
    cancelSearchRequest()

    try {
      localStorage.removeItem(AGORA_PROFILES_STORAGE_KEY)
      localStorage.removeItem(AGORA_BOOKMARKS_STORAGE_KEY)
      localStorage.removeItem(AGORA_NOTIF_READ_AT_STORAGE_KEY)
      localStorage.removeItem('agnostr:v1:agora_hidden_trending_topics')
    } catch {
      // Ignore storage errors
    }
    clearAllCachedOwnNotes()
    clearAllAgoraExtrasStorage()

    setActive(false)
    setActiveTabState('following')
    setFeedFilter('all')
    setActiveListIdState(null)
    setDensityState('comfortable')
    setLoadingFeed(false)
    setLoadingMore(false)
    setFollowingItems([])
    setGlobalItems([])
    setListFeedItems([])
    setTrendingCandidates([])
    setPendingNewCount(0)
    setHiddenTrendingTopics([])
    setProfilesByPubkey({})
    setNotesById({})
    setStatsByNoteId({})
    setAuthorRelaysByPubkey({})
    setNip05StatusByPubkey({})
    setMuteList(EMPTY_MUTE_LIST)
    setCustomLists([])
    setArticlesById({})
    setActiveArticleId(null)
    setPollsById({})
    setPollResultsById({})
    setNavStackDepth(0)
    setDeletedVersion(0)
    setFollowingPubkeys([])
    setBookmarkedIds([])
    setMyNip65Relays(null)
    setNotifications([])
    setLastNotifReadAt(0)
    setThread(null)
    setProfileView(null)
    setSearchQuery('')
    setActiveHashtag(null)
    setSearchResults([])
    setSearchProfiles([])
    setSearchLoading(false)
  }, [cancelSearchRequest])

  // Unmount cleanup (timers & in-flight one-shot subs; preserves localStorage cache)
  useEffect(() => {
    const cancels = activeCancelsRef.current
    return () => {
      cancelSearchRequest()
      for (const cancel of Array.from(cancels)) {
        cancel()
      }
      cancels.clear()
      if (profilePersistTimerRef.current !== null) window.clearTimeout(profilePersistTimerRef.current)
      if (profileFlushTimerRef.current !== null) window.clearTimeout(profileFlushTimerRef.current)
      if (noteFlushTimerRef.current !== null) window.clearTimeout(noteFlushTimerRef.current)
      if (statsFetchTimerRef.current !== null) window.clearTimeout(statsFetchTimerRef.current)
      if (statsStateFlushTimerRef.current !== null) window.clearTimeout(statsStateFlushTimerRef.current)
      if (followingCacheTimerRef.current !== null) window.clearTimeout(followingCacheTimerRef.current)
      if (globalCacheTimerRef.current !== null) window.clearTimeout(globalCacheTimerRef.current)
      if (profileRetryTimerRef.current !== null) window.clearTimeout(profileRetryTimerRef.current)
    }
  }, [cancelSearchRequest])

  const visibleThread = useMemo<AgoraThreadState | null>(() => {
    if (!thread) return null
    return {
      ...thread,
      ancestors: thread.ancestors.filter((n) => !blockedSet.has(n.pubkey)),
      focusedNote:
        thread.focusedNote && !blockedSet.has(thread.focusedNote.pubkey)
          ? thread.focusedNote
          : null,
      replies: thread.replies.filter((n) => !blockedSet.has(n.pubkey)),
    }
  }, [thread, blockedSet])

  const visibleProfileView = useMemo<AgoraProfileViewState | null>(() => {
    if (!profileView) return null
    if (blockedSet.has(profileView.pubkey)) {
      return {
        ...profileView,
        posts: [],
        replies: [],
        likes: [],
      }
    }
    return {
      ...profileView,
      likes: profileView.likes.filter((n) => !blockedSet.has(n.pubkey)),
    }
  }, [profileView, blockedSet])

  const visibleSearchResults = useMemo(
    () =>
      searchResults.filter(
        (n) => !blockedSet.has(n.pubkey) && !deletedNoteIdsRef.current.has(n.id)
      ),
    [searchResults, blockedSet]
  )

  const visibleSearchProfiles = useMemo(
    () => searchProfiles.filter((p) => !blockedSet.has(p.pubkey)),
    [searchProfiles, blockedSet]
  )

  const articles = useMemo<AgoraArticle[]>(() => {
    return Object.values(articlesById)
      .filter((a) => !blockedSet.has(a.pubkey))
      .sort((a, b) => b.publishedAt - a.publishedAt || b.createdAt - a.createdAt)
  }, [articlesById, blockedSet])

  const activeArticle = useMemo<AgoraArticle | null>(() => {
    if (!activeArticleId) return null
    const art = articlesById[activeArticleId] ?? null
    if (!art || blockedSet.has(art.pubkey)) return null
    return art
  }, [activeArticleId, articlesById, blockedSet])

  const polls = useMemo<AgoraPoll[]>(() => {
    return Object.values(pollsById)
      .filter((p) => !blockedSet.has(p.pubkey) && !mutePubkeySet.has(p.pubkey))
      .sort((a, b) => b.createdAt - a.createdAt)
  }, [pollsById, blockedSet, mutePubkeySet])

  const myProfile = profilesByPubkey[myPubkey] ?? null

  return useMemo<AgoraEngine>(
    () => ({
      active,
      activate,
      resetAll,
      myPubkey,
      myProfile,
      socialRelays,
      myNip65Relays,
      queryRelaysOneShot: queryOneShot,

      activeTab,
      setActiveTab,
      feedFilter,
      setFeedFilter,
      activeListId,
      setActiveListId,
      density,
      setDensity,
      feedItems,
      loadingFeed,
      loadingMore,
      hasMore,
      pendingNewCount,
      flushPendingNotes,
      refresh,
      loadMore,

      canNavigateBack,
      navigateBack,

      profilesByPubkey,
      notesById,
      statsByNoteId,
      authorRelaysByPubkey,
      nip05StatusByPubkey,
      ensureNip05Verified,
      getProfile,
      getNote,
      getNoteStats,
      ensureProfiles,
      ensureNotes,

      followingPubkeys,
      isFollowing,
      bookmarkedIds,
      isBookmarked,
      muteList,
      addMutedWord,
      removeMutedWord,
      muteThread,
      unmuteThread,
      isThreadMuted,
      customLists,
      createCustomList,
      updateCustomList,
      deleteCustomList,

      articles,
      articlesById,
      activeArticle,
      openArticle,
      closeArticle,
      polls,
      pollsById,
      pollResultsById,
      publishPoll,
      votePoll,

      notifications: visibleNotifications,
      unreadNotificationCount,
      markNotificationsRead,

      thread: visibleThread,
      openThread,
      openThreadById,
      closeThread,

      profileView: visibleProfileView,
      openProfile,
      setProfileTab,
      closeProfile,

      searchQuery,
      activeHashtag,
      searchResults: visibleSearchResults,
      searchProfiles: visibleSearchProfiles,
      searchLoading,
      runSearch,
      selectHashtag,
      clearSearch,
      trendingHashtags,
      hiddenTrendingTopics,
      hideTrendingTopic,
      unhideTrendingTopic,
      clearHiddenTrendingTopics,
      suggestedProfiles,

      publishing,
      uploadingMedia,
      publishNote,
      publishThread,
      deleteNote,
      replyToNote,
      quoteNote,
      repostNote,
      toggleLike,
      toggleBookmark,
      toggleFollow,
      updateMyProfile,
      recordOptimisticZap,
      uploadMedia,
    }),
    [
      active,
      activate,
      resetAll,
      myPubkey,
      myProfile,
      socialRelays,
      myNip65Relays,
      queryOneShot,
      activeTab,
      setActiveTab,
      feedFilter,
      setFeedFilter,
      activeListId,
      setActiveListId,
      density,
      setDensity,
      feedItems,
      loadingFeed,
      loadingMore,
      hasMore,
      pendingNewCount,
      flushPendingNotes,
      refresh,
      loadMore,
      canNavigateBack,
      navigateBack,
      profilesByPubkey,
      notesById,
      statsByNoteId,
      authorRelaysByPubkey,
      nip05StatusByPubkey,
      ensureNip05Verified,
      getProfile,
      getNote,
      getNoteStats,
      ensureProfiles,
      ensureNotes,
      followingPubkeys,
      isFollowing,
      bookmarkedIds,
      isBookmarked,
      muteList,
      addMutedWord,
      removeMutedWord,
      muteThread,
      unmuteThread,
      isThreadMuted,
      customLists,
      createCustomList,
      updateCustomList,
      deleteCustomList,
      articles,
      articlesById,
      activeArticle,
      openArticle,
      closeArticle,
      polls,
      pollsById,
      pollResultsById,
      publishPoll,
      votePoll,
      visibleNotifications,
      unreadNotificationCount,
      markNotificationsRead,
      visibleThread,
      openThread,
      openThreadById,
      closeThread,
      visibleProfileView,
      openProfile,
      setProfileTab,
      closeProfile,
      searchQuery,
      activeHashtag,
      visibleSearchResults,
      visibleSearchProfiles,
      searchLoading,
      runSearch,
      selectHashtag,
      clearSearch,
      trendingHashtags,
      hiddenTrendingTopics,
      hideTrendingTopic,
      unhideTrendingTopic,
      clearHiddenTrendingTopics,
      suggestedProfiles,
      publishing,
      uploadingMedia,
      publishNote,
      publishThread,
      deleteNote,
      replyToNote,
      quoteNote,
      repostNote,
      toggleLike,
      toggleBookmark,
      toggleFollow,
      updateMyProfile,
      recordOptimisticZap,
      uploadMedia,
    ]
  )
}
