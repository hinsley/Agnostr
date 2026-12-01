import {
  buildDeliveryFailureInfo,
  chatRetries,
  isUnconfirmed,
  publishChatWire,
} from '../lib/chatDelivery.ts'
import {
  applyDmReaction,
  dmTargetId,
  isDmTargetId,
  mergeDmMessageMetadata,
  type DmReactionUpdate,
} from '../lib/dmMessageActions.ts'
import { rememberLiveDmPush } from '../lib/pushDisplay.ts'
import {
  flushProfileSeenEventIds,
  isProfileVaultSwapPending,
  recordProfileSeenEventIds,
} from '../lib/profileVault.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PushPokePayload } from '../types/notifications.ts'
import type {
  DeliveryFailureInfo,
  DmMessage,
  DmProtocol,
  DmThread,
  ImageAttachment,
  ReactionSummary,
  RelayRejectionDetail,
  VoiceMemoAttachment,
} from '../types/protocol.ts'
import type { TorrentAttachment } from '../types/torrent.ts'
import {
  foldInlineReactionsInMessages,
  KIND_GIFT_WRAP,
  parseInlineReactionControl,
  toggleReactionOnList,
  verifyEventCached,
} from '../lib/bitchatProtocol.ts'
import { isAutoAnonNickname } from '../lib/deviceSync.ts'
import { CORE_DM_RELAYS, isBlockedRelayUrl, normalizeRelayUrl } from '../lib/geoRelays.ts'
import {
  createEncryptedDmEvent,
  decodeDmImagePayload,
  decodeDmTorrentPayload,
  decodeDmVoicePayload,
  decryptGiftWrapEvent,
  encodeDmImagePayload,
  encodeDmTorrentPayload,
  encodeDmVoicePayload,
} from '../lib/dmCrypto.ts'
import {
  bytesToHex,
  encodeNpubSafe,
  formatDisplayHandle,
  type IdentityManager,
  type SigningKeyMaterial,
} from '../lib/identity.ts'
import type { PresenceTracker } from '../lib/presenceService.ts'
import type { RelayPool } from '../lib/relayPool.ts'
import { KeyedFifoQueue } from '../lib/sendQueue.ts'
import {
  isEphemeralPendingMessage,
  isStuckMediaPlaceholder,
  loadDmClearedAt,
  loadDmReadAt,
  loadDmSeenWrapIds,
  loadDmThreads,
  saveDmClearedAt,
  saveDmReadAt,
  saveDmSeenWrapIds,
  saveDmThreads,
} from '../lib/storage.ts'
import { formatTorrentFallbackText } from '../lib/torrentProtocol.ts'
import { formatVoiceDuration } from '../lib/voiceRecorder.ts'

const DM_LOOKBACK_SEC = 3 * 24 * 60 * 60 // 3 days to account for NIP-59 ±2d randomized timestamps

export function pickBestPeerNickname(
  pubkey: string,
  ...candidates: Array<string | null | undefined>
): string {
  for (const raw of candidates) {
    const clean = (raw ?? '').trim().slice(0, 32)
    if (!isAutoAnonNickname(clean)) {
      return clean
    }
  }
  return `anon${pubkey.toLowerCase().slice(-4)}`
}

export function getDmOrderKey(msg: Pick<DmMessage, 'orderMs' | 'createdAt'>): number {
  return typeof msg.orderMs === 'number' && Number.isFinite(msg.orderMs)
    ? msg.orderMs
    : msg.createdAt * 1000
}

export function compareDmMessages(a: DmMessage, b: DmMessage): number {
  const pending = Number(isUnconfirmed(a)) - Number(isUnconfirmed(b))
  if (pending !== 0) return pending
  const diff = getDmOrderKey(a) - getDmOrderKey(b)
  if (diff !== 0) return diff
  const left = a.wireId ?? a.id
  const right = b.wireId ?? b.id
  return left < right ? -1 : left > right ? 1 : 0
}

function getMaxOrderMs(messages: readonly DmMessage[]): number {
  let max = 0
  for (const m of messages) {
    const k = getDmOrderKey(m)
    if (k > max) max = k
  }
  return max
}

function formatDmPreview(msg: DmMessage): string {
  if (msg.voiceMemo) {
    return msg.content
      ? `🎤 ${msg.content}`.slice(0, 96)
      : `🎤 Voice memo (${formatVoiceDuration(msg.voiceMemo.durationSec)})`
  }
  if (msg.imageAttachment) {
    return msg.content
      ? `🖼️ ${msg.content}`.slice(0, 96)
      : msg.imageAttachment.width > 0 && msg.imageAttachment.height > 0
        ? `🖼️ Image (${msg.imageAttachment.width}×${msg.imageAttachment.height})`
        : '🖼️ Image'
  }
  if (msg.torrentAttachment) {
    return msg.content
      ? `📦 ${msg.content}`.slice(0, 96)
      : formatTorrentFallbackText(msg.torrentAttachment).slice(0, 96)
  }
  return msg.content.slice(0, 96)
}

function getMaxThreadTimestampSec(thread: DmThread | undefined, extraMaxSec?: number): number {
  let maxSec =
    typeof extraMaxSec === 'number' && Number.isFinite(extraMaxSec) && extraMaxSec > 0
      ? Math.floor(extraMaxSec)
      : 0
  if (!thread) return maxSec
  if (typeof thread.lastMessageAt === 'number' && Number.isFinite(thread.lastMessageAt)) {
    maxSec = Math.max(maxSec, Math.floor(thread.lastMessageAt))
  }
  for (const m of thread.messages) {
    if (typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) {
      maxSec = Math.max(maxSec, Math.floor(m.createdAt))
    }
  }
  return maxSec
}

function isDuplicateIncomingDm(existingMessages: readonly DmMessage[], candidate: DmMessage): boolean {
  const candidateSender = candidate.senderPubkey.toLowerCase()
  return existingMessages.some(
    (m) =>
      m.id === candidate.id ||
      Boolean(candidate.wireId && m.wireId && m.wireId === candidate.wireId) ||
      (!m.isOwn &&
        m.senderPubkey.toLowerCase() === candidateSender &&
        m.createdAt === candidate.createdAt &&
        m.content === candidate.content &&
        !candidate.voiceMemo &&
        !candidate.imageAttachment &&
        !candidate.torrentAttachment &&
        !m.voiceMemo &&
        !m.imageAttachment &&
        !m.torrentAttachment)
  )
}

const MAX_DM_REACTION_ACTION_TS = 5000

interface IncomingDmReactionUpdate {
  peer: string
  target: string
  sender: string
  emoji: string
  own: boolean
  isRemoval?: boolean
  customEmojiUrl?: string
  createdAt: number
  eventId: string
}

interface DmReactionActionRecord {
  peer: string
  createdAt: number
  isRemoval: boolean
  eventId: string
}

function shouldApplyDmReactionAction(
  map: Map<string, DmReactionActionRecord>,
  key: string,
  next: DmReactionActionRecord
): boolean {
  const prev = map.get(key)
  if (prev) {
    if (next.createdAt < prev.createdAt) return false
    if (next.createdAt === prev.createdAt) {
      const nextRank = next.isRemoval ? 1 : 0
      const prevRank = prev.isRemoval ? 1 : 0
      if (nextRank < prevRank) return false
      if (nextRank === prevRank && next.eventId <= prev.eventId) return false
    }
    map.delete(key)
  } else if (map.size >= MAX_DM_REACTION_ACTION_TS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, next)
  return true
}

function matchesDmReactionTarget(message: DmMessage, target: string): boolean {
  return (
    dmTargetId(message) === target ||
    message.id === target ||
    (typeof message.wireId === 'string' && message.wireId === target)
  )
}

function findIncomingDmReactionTarget(
  threads: DmThread[],
  update: IncomingDmReactionUpdate
): DmMessage | undefined {
  const peerLower = update.peer.toLowerCase()
  return threads
    .find((thread) => thread.peerPubkey.toLowerCase() === peerLower)
    ?.messages.find((message) => matchesDmReactionTarget(message, update.target))
}

function applyIncomingDmReactionToMessage(
  message: DmMessage,
  update: IncomingDmReactionUpdate
): DmMessage {
  const reactions = message.reactions ?? []
  const idx = reactions.findIndex((r) => r.emoji === update.emoji)
  if (update.isRemoval) {
    if (idx === -1) return message
    const rec = reactions[idx]
    if (!rec.pubkeys.includes(update.sender)) return message
    const pubkeys = rec.pubkeys.filter((pk) => pk !== update.sender)
    if (pubkeys.length === 0) {
      return { ...message, reactions: reactions.filter((_, i) => i !== idx) }
    }
    const nextReactions = reactions.slice()
    nextReactions[idx] = {
      ...rec,
      pubkeys,
      count: pubkeys.length,
      reactedByMe: update.own ? false : rec.reactedByMe,
    }
    return { ...message, reactions: nextReactions }
  }
  if (idx !== -1) {
    const rec = reactions[idx]
    const customEmojiUrl = rec.customEmojiUrl ?? update.customEmojiUrl
    if (rec.pubkeys.includes(update.sender)) {
      const needsOwn = update.own && !rec.reactedByMe
      const needsUrl = Boolean(customEmojiUrl && customEmojiUrl !== rec.customEmojiUrl)
      if (!needsOwn && !needsUrl) return message
      const nextReactions = reactions.slice()
      nextReactions[idx] = {
        ...rec,
        ...(needsOwn ? { reactedByMe: true } : {}),
        ...(customEmojiUrl ? { customEmojiUrl } : {}),
      }
      return { ...message, reactions: nextReactions }
    }
    const pubkeys = [...rec.pubkeys, update.sender]
    const nextReactions = reactions.slice()
    nextReactions[idx] = {
      emoji: update.emoji,
      pubkeys,
      count: pubkeys.length,
      reactedByMe: update.own || rec.reactedByMe,
      ...(customEmojiUrl ? { customEmojiUrl } : {}),
    }
    return { ...message, reactions: nextReactions }
  }
  if (reactions.length >= 64) return message
  const next: ReactionSummary = {
    emoji: update.emoji,
    pubkeys: [update.sender],
    count: 1,
    reactedByMe: update.own,
    ...(update.customEmojiUrl ? { customEmojiUrl: update.customEmojiUrl } : {}),
  }
  return { ...message, reactions: [...reactions, next] }
}

function applyIncomingDmReaction(
  threads: DmThread[],
  update: IncomingDmReactionUpdate
): DmThread[] {
  const peerLower = update.peer.toLowerCase()
  const index = threads.findIndex((thread) => thread.peerPubkey.toLowerCase() === peerLower)
  if (index === -1) return threads
  const thread = threads[index]
  const messageIndex = thread.messages.findIndex((message) =>
    matchesDmReactionTarget(message, update.target)
  )
  if (messageIndex === -1) return threads
  const message = thread.messages[messageIndex]
  const next = applyIncomingDmReactionToMessage(message, update)
  if (next === message) return threads
  const messages = thread.messages.slice()
  messages[messageIndex] = next
  const result = threads.slice()
  result[index] = { ...thread, messages }
  return result
}

const MAX_SEEN_DM_INLINE_REACTION_IDS = 5000
const MAX_PENDING_DM_INLINE_PER_PEER = 200

interface PendingDmInlineReaction {
  id: string
  peer: string
  targetPrefix: string
  sender: string
  emoji: string
  customEmojiUrl?: string
  createdAt: number
}

function findDmMessageIndexByPrefix(messages: readonly DmMessage[], targetPrefix: string): number {
  let prefixIdx = -1
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    const idLower = (m.id || '').toLowerCase()
    const wireLower = (m.wireId || '').toLowerCase()
    if (idLower === targetPrefix || (wireLower && wireLower === targetPrefix)) {
      return i
    }
    if (
      prefixIdx === -1 &&
      (idLower.startsWith(targetPrefix) || (wireLower && wireLower.startsWith(targetPrefix)))
    ) {
      prefixIdx = i
    }
  }
  return prefixIdx
}

function applyDmInlineReactionToggle(
  threads: DmThread[],
  reaction: PendingDmInlineReaction,
  ownPubkeys: ReadonlySet<string>
): { threads: DmThread[]; found: boolean } {
  const peerLower = reaction.peer.toLowerCase()
  const threadIdx = threads.findIndex((t) => t.peerPubkey.toLowerCase() === peerLower)
  if (threadIdx === -1) return { threads, found: false }
  const thread = threads[threadIdx]
  const msgIdx = findDmMessageIndexByPrefix(thread.messages, reaction.targetPrefix)
  if (msgIdx === -1) return { threads, found: false }
  const target = thread.messages[msgIdx]
  const nextReactions = toggleReactionOnList(target.reactions ?? [], {
    emoji: reaction.emoji,
    pubkey: reaction.sender,
    ownPubkeys,
    customEmojiUrl: reaction.customEmojiUrl,
  })
  if (nextReactions === target.reactions) return { threads, found: true }
  const messages = thread.messages.slice()
  messages[msgIdx] = { ...target, reactions: nextReactions }
  const nextThreads = threads.slice()
  nextThreads[threadIdx] = { ...thread, messages }
  return { threads: nextThreads, found: true }
}

function scrubThreadsInlineReactions(
  rawThreads: DmThread[],
  ownPubkeys: Set<string>
): { threads: DmThread[]; changed: boolean; foldedControlIds: string[] } {
  let changed = false
  const foldedControlIds: string[] = []
  const nextThreads = rawThreads.map((t) => {
    for (const m of t.messages) {
      if (
        !m.voiceMemo &&
        !m.imageAttachment &&
        !m.torrentAttachment &&
        parseInlineReactionControl(m.content)
      ) {
        if (m.id) foldedControlIds.push(m.id.toLowerCase())
        if (m.wireId) foldedControlIds.push(m.wireId.toLowerCase())
      }
    }
    const folded = foldInlineReactionsInMessages(t.messages, ownPubkeys)
    if (folded === t.messages) return t
    changed = true
    const tail = folded[folded.length - 1]
    return {
      ...t,
      messages: folded,
      lastMessageAt: tail ? tail.createdAt : t.lastMessageAt,
      lastPreview: tail ? formatDmPreview(tail) : '',
    }
  })
  return {
    threads: changed ? nextThreads : rawThreads,
    changed,
    foldedControlIds,
  }
}

export interface UseDirectMessagesOptions {
  pool: RelayPool | null
  identityManager: IdentityManager
  presenceTracker: PresenceTracker
  dmRelays: readonly string[]
  activeGeohash: string
  activeDmPeer: string | null
  blockedPubkeys: Set<string>
  ownPubkeys?: Set<string>
  identityVersion: number
  onIncomingDm?: (senderHandle: string, preview: string, peerPubkey: string) => void
  onNotifyPushPoke?: (payload: PushPokePayload) => void
  onError?: (title: string, detail?: string, retryMessageId?: string) => void
}

export function useDirectMessages(opts: UseDirectMessagesOptions) {
  const {
    pool,
    identityManager,
    presenceTracker,
    dmRelays,
    activeGeohash,
    activeDmPeer,
    blockedPubkeys,
    ownPubkeys,
    identityVersion,
    onIncomingDm,
    onNotifyPushPoke,
    onError,
  } = opts

  const getOwnerPubkey = useCallback(
    () => identityManager.getMasterKeyMaterial().pubkey.trim().toLowerCase(),
    [identityManager]
  )
  const persistThreads = useCallback(
    (nextThreads: DmThread[]) => {
      if (isProfileVaultSwapPending()) return
      saveDmThreads(nextThreads, getOwnerPubkey())
    },
    [getOwnerPubkey]
  )

  const [initialDmHydration] = useState<{
    threads: DmThread[]
    foldedControlIds: string[]
  }>(() => {
    const owner = identityManager.getMasterKeyMaterial().pubkey.trim().toLowerCase()
    const ownSet = new Set<string>(ownPubkeys ?? [])
    ownSet.add(owner)
    const scrubbed = scrubThreadsInlineReactions(loadDmThreads(owner), ownSet)
    if (scrubbed.changed && !isProfileVaultSwapPending()) {
      saveDmThreads(scrubbed.threads, owner)
    }
    return { threads: scrubbed.threads, foldedControlIds: scrubbed.foldedControlIds }
  })
  const [threads, setThreads] = useState<DmThread[]>(initialDmHydration.threads)
  const [dmClearedAt, setDmClearedAt] = useState<Record<string, number>>(() => loadDmClearedAt())
  const [dmReadAt, setDmReadAt] = useState<Record<string, number>>(() => loadDmReadAt())
  const lastOwnerPubkeyRef = useRef<string>(
    identityManager.getMasterKeyMaterial().pubkey.trim().toLowerCase()
  )
  const dmClearedAtRef = useRef<Record<string, number>>(dmClearedAt)
  const dmReadAtRef = useRef<Record<string, number>>(dmReadAt)
  const threadsRef = useRef<DmThread[]>(threads)
  const dmSendQueueRef = useRef<KeyedFifoQueue>(new KeyedFifoQueue())
  const dmRelaysRef = useRef<readonly string[]>(dmRelays)
  const processedWrapIdsRef = useRef<Set<string>>(new Set())
  const seenWrapFlushTimerRef = useRef<number | null>(null)
  const dmSubSeqRef = useRef<number>(0)
  const activeDmPeerRef = useRef<string | null>(activeDmPeer)
  const blockedRef = useRef<Set<string>>(blockedPubkeys)
  const ownPubkeysRef = useRef<Set<string>>(ownPubkeys ?? new Set())
  const onIncomingRef = useRef(onIncomingDm)
  const onNotifyPushPokeRef = useRef(onNotifyPushPoke)
  const onErrorRef = useRef(onError)

  // Hold out-of-order authenticated actions until their parent is genuinely available.
  // Existing parents update directly, without a separate render/effect round trip.
  const reactionActionTsRef = useRef(new Map<string, DmReactionActionRecord>())
  const pendingReactions = useRef(new Map<string, IncomingDmReactionUpdate>())
  const seenInlineReactionIdsRef = useRef(new Set<string>(initialDmHydration.foldedControlIds))
  const pendingInlineReactionsRef = useRef(new Map<string, PendingDmInlineReaction[]>())

  const rememberSeenInlineReactionId = useCallback((rawId: string): boolean => {
    const id = rawId.trim().toLowerCase()
    if (!id) return false
    const seen = seenInlineReactionIdsRef.current
    if (seen.has(id)) return false
    if (seen.size >= MAX_SEEN_DM_INLINE_REACTION_IDS) {
      const oldest = seen.values().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.add(id)
    return true
  }, [])

  const acceptIncomingInlineReaction = useCallback(
    (reaction: PendingDmInlineReaction) => {
      if (!rememberSeenInlineReactionId(reaction.id)) return
      const peerLower = reaction.peer.toLowerCase()
      const existingThread = threadsRef.current.find(
        (t) => t.peerPubkey.toLowerCase() === peerLower
      )
      if (
        existingThread &&
        findDmMessageIndexByPrefix(existingThread.messages, reaction.targetPrefix) !== -1
      ) {
        setThreads((prev) => applyDmInlineReactionToggle(prev, reaction, ownPubkeysRef.current).threads)
        return
      }
      const list = pendingInlineReactionsRef.current.get(peerLower) ?? []
      if (!list.some((p) => p.id === reaction.id)) {
        pendingInlineReactionsRef.current.set(
          peerLower,
          [...list, reaction].slice(-MAX_PENDING_DM_INLINE_PER_PEER)
        )
      }
    },
    [rememberSeenInlineReactionId]
  )

  const acceptIncomingReaction = useCallback((reaction: IncomingDmReactionUpdate) => {
    const actionKey = `${reaction.target}\0${reaction.emoji}\0${reaction.sender}`
    if (
      !shouldApplyDmReactionAction(reactionActionTsRef.current, actionKey, {
        peer: reaction.peer,
        createdAt: reaction.createdAt,
        isRemoval: Boolean(reaction.isRemoval),
        eventId: reaction.eventId,
      })
    ) {
      return
    }
    if (findIncomingDmReactionTarget(threadsRef.current, reaction)) {
      setThreads((prev) => applyIncomingDmReaction(prev, reaction))
      return
    }
    const key = JSON.stringify([reaction.peer, reaction.target, reaction.sender, reaction.emoji])
    const pending = pendingReactions.current
    if (pending.has(key)) {
      pending.delete(key)
    } else if (pending.size >= 256) {
      pending.delete(pending.keys().next().value!)
    }
    pending.set(key, reaction)
  }, [])

  useLayoutEffect(() => {
    const matched: IncomingDmReactionUpdate[] = []
    for (const [key, reaction] of pendingReactions.current) {
      if (!findIncomingDmReactionTarget(threads, reaction)) continue
      pendingReactions.current.delete(key)
      if (!blockedRef.current.has(reaction.sender)) matched.push(reaction)
    }
    const matchedInline: PendingDmInlineReaction[] = []
    for (const [peerLower, list] of pendingInlineReactionsRef.current) {
      const thread = threads.find((t) => t.peerPubkey.toLowerCase() === peerLower)
      if (!thread) continue
      const remaining: PendingDmInlineReaction[] = []
      for (const item of list) {
        if (findDmMessageIndexByPrefix(thread.messages, item.targetPrefix) !== -1) {
          if (!blockedRef.current.has(item.sender.toLowerCase())) {
            matchedInline.push(item)
          }
        } else {
          remaining.push(item)
        }
      }
      if (remaining.length > 0) {
        pendingInlineReactionsRef.current.set(peerLower, remaining)
      } else {
        pendingInlineReactionsRef.current.delete(peerLower)
      }
    }
    if (matched.length || matchedInline.length) {
      matched.sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          (a.isRemoval ? 1 : 0) - (b.isRemoval ? 1 : 0) ||
          a.eventId.localeCompare(b.eventId)
      )
      matchedInline.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      setThreads((prev) => {
        let next = matched.reduce(applyIncomingDmReaction, prev)
        for (const item of matchedInline) {
          next = applyDmInlineReactionToggle(next, item, ownPubkeysRef.current).threads
        }
        return next
      })
    }
  }, [threads])

  // Optimistic rows are presentation only: storage and device sync consume confirmed threads.
  const outgoingReactions = useRef(new Map<string, DmReactionUpdate>())
  const [optimisticReactions, setOptimisticReactions] = useState<DmReactionUpdate[]>([])
  const reactionIdentity = useMemo(() => {
    void identityVersion
    return identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
  }, [identityManager, identityVersion])
  const updateOptimisticReactions = useCallback(() => {
    setOptimisticReactions(Array.from(outgoingReactions.current.values()))
  }, [])
  const dropReactionsForPeer = useCallback((peer: string) => {
    const peerLower = peer.toLowerCase()
    for (const [key, r] of pendingReactions.current) {
      if (r.peer.toLowerCase() === peerLower) pendingReactions.current.delete(key)
    }
    for (const [key, r] of outgoingReactions.current) {
      if (r.peer.toLowerCase() === peerLower) outgoingReactions.current.delete(key)
    }
    for (const [key, rec] of reactionActionTsRef.current) {
      if (rec.peer.toLowerCase() === peerLower) reactionActionTsRef.current.delete(key)
    }
    pendingInlineReactionsRef.current.delete(peerLower)
    updateOptimisticReactions()
  }, [updateOptimisticReactions])

  useLayoutEffect(() => {
    threadsRef.current = threads
  }, [threads])

  useLayoutEffect(() => {
    dmRelaysRef.current = dmRelays
  }, [dmRelays])

  const resolveDmPublishRelays = useCallback((): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    const pushValid = (raw: string) => {
      const normalized = normalizeRelayUrl(raw)
      if (!normalized || seen.has(normalized) || isBlockedRelayUrl(normalized)) return
      seen.add(normalized)
      out.push(normalized)
    }
    for (const u of dmRelaysRef.current) pushValid(u)
    for (const u of CORE_DM_RELAYS) pushValid(u)
    return out
  }, [])

  const effectiveDmRelays = useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    const pushValid = (raw: string) => {
      const normalized = normalizeRelayUrl(raw)
      if (!normalized || seen.has(normalized) || isBlockedRelayUrl(normalized)) return
      seen.add(normalized)
      out.push(normalized)
    }
    for (const u of dmRelays) pushValid(u)
    for (const u of CORE_DM_RELAYS) pushValid(u)
    return out
  }, [dmRelays])

  useLayoutEffect(() => {
    onNotifyPushPokeRef.current = onNotifyPushPoke
  }, [onNotifyPushPoke])

  useLayoutEffect(() => {
    onErrorRef.current = onError
  }, [onError])

  useLayoutEffect(() => {
    dmClearedAtRef.current = dmClearedAt
  }, [dmClearedAt])

  useLayoutEffect(() => {
    dmReadAtRef.current = dmReadAt
  }, [dmReadAt])

  useLayoutEffect(() => {
    activeDmPeerRef.current = activeDmPeer
  }, [activeDmPeer])

  useLayoutEffect(() => {
    blockedRef.current = blockedPubkeys
  }, [blockedPubkeys])

  useLayoutEffect(() => {
    ownPubkeysRef.current = ownPubkeys ?? new Set()
  }, [ownPubkeys])

  const persistSeenWrapIdsNow = useCallback(() => {
    if (seenWrapFlushTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(seenWrapFlushTimerRef.current)
      seenWrapFlushTimerRef.current = null
    }
    if (isProfileVaultSwapPending()) return
    saveDmSeenWrapIds(processedWrapIdsRef.current)
  }, [])

  const markWrapIdSeen = useCallback((rawId: string, schedulePersist = true) => {
    const id = rawId.trim().toLowerCase()
    if (!id) return
    const set = processedWrapIdsRef.current
    if (set.has(id)) {
      set.delete(id)
    }
    set.add(id)
    while (set.size > 2000) {
      const oldest = set.values().next().value
      if (!oldest) break
      set.delete(oldest)
    }
    if (schedulePersist && seenWrapFlushTimerRef.current === null && typeof window !== 'undefined') {
      seenWrapFlushTimerRef.current = window.setTimeout(() => {
        seenWrapFlushTimerRef.current = null
        if (isProfileVaultSwapPending()) return
        saveDmSeenWrapIds(processedWrapIdsRef.current)
      }, 400)
    }
  }, [])

  const flushDmPersistence = useCallback(() => {
    if (isProfileVaultSwapPending()) return
    saveDmReadAt(dmReadAtRef.current)
    saveDmClearedAt(dmClearedAtRef.current)
    saveDmThreads(threadsRef.current, getOwnerPubkey())
    persistSeenWrapIdsNow()
    flushProfileSeenEventIds()
  }, [getOwnerPubkey, persistSeenWrapIdsNow])

  const removeUnconfirmedDm = useCallback((peerPubkey: string, messageId: string) => {
    const pk = peerPubkey.trim().toLowerCase()
    const cleanId = messageId.trim()
    if (!pk || !cleanId) return
    const strip = (list: DmThread[]): DmThread[] => {
      let mutated = false
      const next = list.map((t) => {
        if (t.peerPubkey.toLowerCase() !== pk) return t
        const target = t.messages.find((m) => m.id === cleanId)
        if (!target || !target.isOwn || !isUnconfirmed(target)) return t
        mutated = true
        const remaining = t.messages.filter((m) => m.id !== cleanId)
        const tail = remaining.at(-1)
        return {
          ...t,
          messages: remaining,
          lastMessageAt: tail?.createdAt ?? 0,
          lastPreview: tail ? formatDmPreview(tail) : '',
        }
      })
      if (!mutated) return list
      return [...next].sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    }
    const syncNext = strip(threadsRef.current)
    if (syncNext !== threadsRef.current) {
      threadsRef.current = syncNext
      persistThreads(syncNext)
    }
    setThreads((prev) => {
      const next = strip(prev)
      if (next !== prev) persistThreads(next)
      return next
    })
  }, [persistThreads])

  const discardFailedDm = useCallback(
    (peerPubkey: string, messageId: string) => {
      const cleanId = messageId.trim()
      if (!cleanId) return
      chatRetries.discard(cleanId)
      removeUnconfirmedDm(peerPubkey, cleanId)
    },
    [removeUnconfirmedDm]
  )

  // Strict owner isolation on in-place identity switches (setLocalSecret / rotateEphemeral / NIP-07)
  // + synchronous hydration of seen wrap IDs before subscriptions mount
  useLayoutEffect(() => {
    const nextOwner = getOwnerPubkey()
    const ownerChanged = lastOwnerPubkeyRef.current !== nextOwner
    if (ownerChanged) {
      lastOwnerPubkeyRef.current = nextOwner
      if (seenWrapFlushTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(seenWrapFlushTimerRef.current)
        seenWrapFlushTimerRef.current = null
      }
      dmSendQueueRef.current.clearAll()
      processedWrapIdsRef.current.clear()
      reactionActionTsRef.current.clear()
      pendingReactions.current.clear()
      seenInlineReactionIdsRef.current.clear()
      pendingInlineReactionsRef.current.clear()
      outgoingReactions.current.clear()
      updateOptimisticReactions()

      const ownSet = new Set<string>(ownPubkeysRef.current)
      ownSet.add(nextOwner)
      const scrubbed = scrubThreadsInlineReactions(loadDmThreads(nextOwner), ownSet)
      for (const ctrlId of scrubbed.foldedControlIds) {
        seenInlineReactionIdsRef.current.add(ctrlId)
        processedWrapIdsRef.current.add(ctrlId)
      }
      if (scrubbed.changed && !isProfileVaultSwapPending()) {
        saveDmThreads(scrubbed.threads, nextOwner)
      }
      const nextThreads = scrubbed.threads
      threadsRef.current = nextThreads
      setThreads(nextThreads)

      const nextClearedAt = nextThreads.length > 0 ? loadDmClearedAt() : {}
      const nextReadAt = nextThreads.length > 0 ? loadDmReadAt() : {}
      dmClearedAtRef.current = nextClearedAt
      setDmClearedAt(nextClearedAt)
      dmReadAtRef.current = nextReadAt
      setDmReadAt(nextReadAt)
      if (!isProfileVaultSwapPending() && nextThreads.length === 0) {
        saveDmClearedAt({})
        saveDmReadAt({})
        saveDmSeenWrapIds([])
      }
    }

    const persistedWrapIds = ownerChanged && threadsRef.current.length === 0 ? [] : loadDmSeenWrapIds()
    const seedProfileSeenIds: string[] = []
    for (const id of persistedWrapIds) {
      processedWrapIdsRef.current.add(id)
      seedProfileSeenIds.push(id)
    }
    for (const t of threadsRef.current) {
      for (const m of t.messages) {
        if (m.id) {
          const low = m.id.toLowerCase()
          processedWrapIdsRef.current.add(low)
          seedProfileSeenIds.push(low)
        }
        if (m.wireId) {
          const low = m.wireId.toLowerCase()
          processedWrapIdsRef.current.add(low)
          seedProfileSeenIds.push(low)
        }
      }
    }
    if (seedProfileSeenIds.length > 0) {
      recordProfileSeenEventIds(nextOwner, seedProfileSeenIds)
    }
  }, [getOwnerPubkey, identityVersion, updateOptimisticReactions])

  // Flush debounced DM persistence on pagehide / unmount so reloads never lose read/seen state,
  // while strictly skipping writes during profile vault swaps so old-profile state never leaks
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPageHide = () => {
      if (isProfileVaultSwapPending()) return
      flushDmPersistence()
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      if (!isProfileVaultSwapPending()) {
        persistSeenWrapIdsNow()
      }
    }
  }, [flushDmPersistence, persistSeenWrapIdsNow])

  const markPeerReadSync = useCallback(
    (peerPubkey: string, extraMaxSec?: number) => {
      if (isProfileVaultSwapPending()) return
      const pk = peerPubkey.trim().toLowerCase()
      if (!pk) return
      const curIdx = threadsRef.current.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
      const thread = curIdx !== -1 ? threadsRef.current[curIdx] : undefined
      const maxThreadSec = getMaxThreadTimestampSec(thread, extraMaxSec)
      const prevReadSec = dmReadAtRef.current[pk] ?? 0
      const readSec = Math.max(prevReadSec, Math.floor(Date.now() / 1000), maxThreadSec)

      if (readSec > prevReadSec) {
        const nextReadAt: Record<string, number> = {
          ...dmReadAtRef.current,
          [pk]: readSec,
        }
        dmReadAtRef.current = nextReadAt
        setDmReadAt(nextReadAt)
        saveDmReadAt(nextReadAt)
      }

      if (curIdx !== -1 && threadsRef.current[curIdx].unreadCount > 0) {
        const syncCopy = [...threadsRef.current]
        syncCopy[curIdx] = { ...syncCopy[curIdx], unreadCount: 0 }
        threadsRef.current = syncCopy
        persistThreads(syncCopy)
      }
      setThreads((prev) => {
        const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
        if (idx === -1 || prev[idx].unreadCount === 0) return prev
        const copy = [...prev]
        copy[idx] = { ...copy[idx], unreadCount: 0 }
        persistThreads(copy)
        return copy
      })
      persistSeenWrapIdsNow()
      flushProfileSeenEventIds()
    },
    [persistSeenWrapIdsNow, persistThreads]
  )

  // Immediately clear persisted unread counts on any DM thread whose peer is muted/blocked
  useEffect(() => {
    if (blockedPubkeys.size === 0) return
    setThreads((prev) => {
      let changed = false
      const next = prev.map((t) => {
        if (t.unreadCount > 0 && blockedPubkeys.has(t.peerPubkey.toLowerCase())) {
          changed = true
          return { ...t, unreadCount: 0 }
        }
        return t
      })
      if (changed) {
        persistThreads(next)
        return next
      }
      return prev
    })
  }, [blockedPubkeys, persistThreads])

  useEffect(() => {
    onIncomingRef.current = onIncomingDm
  }, [onIncomingDm])

  // Persist threads on change (strictly bound to current owner & skipped during profile vault swap)
  useEffect(() => {
    if (isProfileVaultSwapPending()) return
    const owner = getOwnerPubkey()
    if (lastOwnerPubkeyRef.current !== owner) return
    saveDmThreads(threads, owner)
  }, [threads, getOwnerPubkey])

  // Mark active thread read whenever opened and persist synchronously so profile switches never see stale unread counts
  useEffect(() => {
    if (!activeDmPeer) return
    markPeerReadSync(activeDmPeer)
  }, [activeDmPeer, markPeerReadSync])

  // Subscribe to kind 1059 gift wraps for master pubkey (+ derived geohash pubkey if enabled)
  useEffect(() => {
    if (!pool || effectiveDmRelays.length === 0) return

    const masterMat = identityManager.getMasterKeyMaterial()
    const geoMat = identityManager.getKeyMaterialForGeohash(activeGeohash)
    const materials: SigningKeyMaterial[] = [masterMat]
    if (geoMat.pubkey !== masterMat.pubkey) {
      materials.push(geoMat)
    }

    const recipientByPubkey = new Map<string, SigningKeyMaterial>()
    for (const mat of materials) {
      recipientByPubkey.set(mat.pubkey.toLowerCase(), mat)
    }

    const pTags = Array.from(recipientByPubkey.keys())
    if (pTags.length === 0) return

    let cancelled = false
    const since = Math.floor(Date.now() / 1000) - DM_LOOKBACK_SEC
    const unsub = pool.subscribe(
      `agnostr-dm-${++dmSubSeqRef.current}`,
      effectiveDmRelays,
      [{ kinds: [KIND_GIFT_WRAP], '#p': pTags, since, limit: 150 }],
      {
        onEvent: (ev) => {
          if (cancelled) return
          if (ev.kind !== KIND_GIFT_WRAP) return
          const evId = ev.id.toLowerCase()
          if (processedWrapIdsRef.current.has(evId)) return
          if (!verifyEventCached(ev)) return
          if (cancelled) return
          markWrapIdSeen(evId, true)
          recordProfileSeenEventIds(masterMat.pubkey, [evId])

          const targetTag = ev.tags.find((t) => t[0] === 'p' && typeof t[1] === 'string')?.[1]?.toLowerCase()
          if (!targetTag) return
          const recipient = recipientByPubkey.get(targetTag)
          if (!recipient) return

          const receivedAtMs = Date.now()
          const wipeGen = identityManager.getWipeGeneration()
          void decryptGiftWrapEvent(ev, recipient).then((decrypted) => {
            if (cancelled || !decrypted) return
            // Drop plaintext if a panic wipe occurred during async decryption
            if (identityManager.getWipeGeneration() !== wipeGen) return

            const senderPk = decrypted.senderPubkey.toLowerCase()
            if (blockedRef.current.has(senderPk)) return
            if (recipientByPubkey.has(senderPk) || ownPubkeysRef.current.has(senderPk)) return // Ignore self-echo wraps

            const rumorSec =
              typeof decrypted.timestampMs === 'number' && Number.isFinite(decrypted.timestampMs)
                ? Math.floor(decrypted.timestampMs / 1000)
                : decrypted.createdAt

            // Drop pre-deletion relay backlog wraps so closed DM threads never resurrect on reload,
            // while still allowing any brand-new DM sent after closeThread() to open a fresh thread.
            const clearedAtSec = dmClearedAtRef.current[senderPk] ?? 0
            if (clearedAtSec > 0 && rumorSec <= clearedAtSec) return

            if (decrypted.ackType && decrypted.embeddedMessageId) {
              chatRetries.confirm(decrypted.embeddedMessageId)
              setThreads((prev) =>
                prev.map((t) => {
                  if (t.peerPubkey.toLowerCase() !== senderPk) return t
                  return {
                    ...t,
                    messages: t.messages.map((m) =>
                      m.id === decrypted.embeddedMessageId
                        ? mergeDmMessageMetadata(m, { ...m, deliveryStatus: decrypted.ackType === 'read' ? 'read' : 'delivered' })
                        : m
                    ).sort(compareDmMessages),
                  }
                })
              )
              return
            }

            if (decrypted.reactionToId) {
              acceptIncomingReaction({
                peer: senderPk,
                target: decrypted.reactionToId,
                sender: senderPk,
                emoji: decrypted.content,
                own: false,
                isRemoval: Boolean(decrypted.reactionRemoval),
                customEmojiUrl: decrypted.customEmojiUrl,
                createdAt: decrypted.createdAt,
                eventId: evId,
              })
              return
            }
            if (!decrypted.content.trim()) return

            const inlineReaction = parseInlineReactionControl(decrypted.content)
            if (inlineReaction) {
              acceptIncomingInlineReaction({
                id: (decrypted.id || evId).toLowerCase(),
                peer: senderPk,
                targetPrefix: inlineReaction.targetPrefix,
                sender: senderPk,
                emoji: inlineReaction.emoji,
                customEmojiUrl: inlineReaction.customEmojiUrl,
                createdAt: decrypted.createdAt,
              })
              return
            }

            const decodedVoice = decodeDmVoicePayload(decrypted.content)
            const decodedImage = decodedVoice ? null : decodeDmImagePayload(decrypted.content)
            const decodedTorrent =
              decodedVoice || decodedImage
                ? null
                : decodeDmTorrentPayload(decrypted.content, senderPk)
            const displayContent = decodedVoice
              ? decodedVoice.caption
              : decodedImage
                ? decodedImage.caption
                : decodedTorrent
                  ? decodedTorrent.caption
                  : decrypted.content
            const previewText = decodedVoice
              ? decodedVoice.caption
                ? `🎤 ${decodedVoice.caption}`
                : `🎤 Voice memo (${formatVoiceDuration(decodedVoice.voiceMemo.durationSec)})`
              : decodedImage
                ? decodedImage.caption
                  ? `🖼️ ${decodedImage.caption}`
                  : decodedImage.imageAttachment.width > 0 && decodedImage.imageAttachment.height > 0
                    ? `🖼️ Image (${decodedImage.imageAttachment.width}×${decodedImage.imageAttachment.height})`
                    : '🖼️ Image'
                : decodedTorrent
                  ? decodedTorrent.caption
                    ? `📦 ${decodedTorrent.caption}`.slice(0, 96)
                    : formatTorrentFallbackText(decodedTorrent.torrentAttachment).slice(0, 96)
                  : decrypted.content.slice(0, 96)

            const presenceNick = presenceTracker.getNickname(senderPk)
            const initialNick = pickBestPeerNickname(senderPk, presenceNick)
            const existingSyncThread = threadsRef.current.find(
              (t) => t.peerPubkey.toLowerCase() === senderPk
            )
            const resolvedNick = pickBestPeerNickname(
              senderPk,
              presenceNick,
              existingSyncThread?.peerNickname
            )
            const resolvedHandle = formatDisplayHandle(resolvedNick, senderPk)
            const isViewing = activeDmPeerRef.current?.toLowerCase() === senderPk
            const readAtSec = dmReadAtRef.current[senderPk] ?? 0
            const isAlreadyRead = isViewing || (readAtSec > 0 && rumorSec <= readAtSec)

            if (isViewing) {
              const nextReadSec = Math.max(readAtSec, Math.floor(Date.now() / 1000), rumorSec)
              if (nextReadSec > readAtSec) {
                const nextReadMap: Record<string, number> = {
                  ...dmReadAtRef.current,
                  [senderPk]: nextReadSec,
                }
                dmReadAtRef.current = nextReadMap
                setDmReadAt(nextReadMap)
                saveDmReadAt(nextReadMap)
              }
            }

            const rawMsgMs = decrypted.timestampMs ?? decrypted.createdAt * 1000
            const orderMs = Math.min(rawMsgMs, receivedAtMs)

            const rawWireId =
              decrypted.embeddedMessageId ||
              (decrypted.protocol === 'nip17' ? decrypted.id : undefined)
            const baseMsg: DmMessage = {
              id: decrypted.id,
              ...(isDmTargetId(rawWireId) ? { wireId: rawWireId } : {}),
              replyToId: decrypted.replyToId,
              peerPubkey: senderPk,
              senderPubkey: senderPk,
              content: displayContent,
              createdAt: decrypted.createdAt,
              isOwn: false,
              protocol: decrypted.protocol,
              voiceMemo: decodedVoice?.voiceMemo,
              imageAttachment: decodedImage?.imageAttachment,
              torrentAttachment: decodedTorrent?.torrentAttachment,
              deliveryStatus: 'delivered',
            }

            const alreadyInSyncThread = existingSyncThread
              ? isDuplicateIncomingDm(existingSyncThread.messages, baseMsg)
              : false
            const shouldNotify = !alreadyInSyncThread && !isAlreadyRead && !blockedRef.current.has(senderPk)

            setThreads((prev) => {
              const existingIdx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === senderPk)
              if (existingIdx !== -1) {
                const existing = prev[existingIdx]
                if (isDuplicateIncomingDm(existing.messages, baseMsg)) return prev
                const nextNick = pickBestPeerNickname(senderPk, presenceNick, existing.peerNickname)
                const nextHandle = formatDisplayHandle(nextNick, senderPk)
                const newMsg: DmMessage = {
                  ...baseMsg,
                  orderMs,
                }
                rememberLiveDmPush(newMsg, evId, masterMat.pubkey)
                const nextMsgs = [...existing.messages, newMsg].sort(compareDmMessages)
                const tail = nextMsgs[nextMsgs.length - 1]
                const updated: DmThread = {
                  ...existing,
                  peerPubkey: senderPk,
                  peerNickname: nextNick,
                  peerDisplayHandle: nextHandle,
                  protocol: decrypted.protocol,
                  messages: nextMsgs,
                  unreadCount: isViewing
                    ? 0
                    : isAlreadyRead
                      ? existing.unreadCount
                      : existing.unreadCount + 1,
                  lastMessageAt: tail.createdAt,
                  lastPreview: formatDmPreview(tail),
                }
                const copy = [...prev]
                copy[existingIdx] = updated
                copy.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
                return copy
              }
              const newMsg: DmMessage = {
                ...baseMsg,
                orderMs,
              }
              rememberLiveDmPush(newMsg, evId, masterMat.pubkey)
              const created: DmThread = {
                peerPubkey: senderPk,
                peerNpub: encodeNpubSafe(senderPk),
                peerNickname: initialNick,
                peerDisplayHandle: formatDisplayHandle(initialNick, senderPk),
                protocol: decrypted.protocol,
                messages: [newMsg],
                unreadCount: isAlreadyRead ? 0 : 1,
                lastMessageAt: newMsg.createdAt,
                lastPreview: formatDmPreview(newMsg),
              }
              return [created, ...prev].sort((a, b) => b.lastMessageAt - a.lastMessageAt)
            })

            if (shouldNotify) {
              onIncomingRef.current?.(resolvedHandle, previewText.slice(0, 80), senderPk)
            }
          })
        },
      }
    )

    return () => {
      cancelled = true
      unsub()
    }
  }, [
    pool,
    effectiveDmRelays,
    activeGeohash,
    identityManager,
    presenceTracker,
    identityVersion,
    acceptIncomingReaction,
    acceptIncomingInlineReaction,
    markWrapIdSeen,
  ])

  const ensureThread = useCallback(
    (peerPubkey: string, nicknameHint?: string, preferredProtocol?: DmProtocol): DmThread => {
      const pk = peerPubkey.trim().toLowerCase()
      const presenceNick = presenceTracker.getNickname(pk)
      const nick = pickBestPeerNickname(pk, nicknameHint, presenceNick)
      const handle = formatDisplayHandle(nick, pk)
      const defaultProto: DmProtocol =
        preferredProtocol ?? (identityManager.getSignMode() === 'extension' ? 'nip17' : 'bitchat')

      markPeerReadSync(pk)

      let target: DmThread | null = null
      setThreads((prev) => {
        const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
        if (idx !== -1) {
          const existing = prev[idx]
          const nextNick = pickBestPeerNickname(
            pk,
            nicknameHint,
            existing.peerNickname,
            presenceNick
          )
          target = {
            ...existing,
            peerPubkey: pk,
            peerNickname: nextNick,
            peerDisplayHandle: formatDisplayHandle(nextNick, pk),
            protocol: preferredProtocol ?? existing.protocol,
            unreadCount: 0,
          }
          const copy = [...prev]
          copy[idx] = target
          persistThreads(copy)
          return copy
        }
        target = {
          peerPubkey: pk,
          peerNpub: encodeNpubSafe(pk),
          peerNickname: nick,
          peerDisplayHandle: handle,
          protocol: defaultProto,
          messages: [],
          unreadCount: 0,
          lastMessageAt: Math.floor(Date.now() / 1000),
          lastPreview: '',
        }
        const next = [target, ...prev]
        persistThreads(next)
        return next
      })
      flushProfileSeenEventIds()

      return (
        target ?? {
          peerPubkey: pk,
          peerNpub: encodeNpubSafe(pk),
          peerNickname: nick,
          peerDisplayHandle: handle,
          protocol: defaultProto,
          messages: [],
          unreadCount: 0,
          lastMessageAt: Math.floor(Date.now() / 1000),
          lastPreview: '',
        }
      )
    },
    [identityManager, presenceTracker, markPeerReadSync, persistThreads]
  )

  const sendDirectMessage = useCallback(
    async (
      peerPubkey: string,
      rawContent: string,
      protocolOverride?: DmProtocol,
      onPublishedId?: (id: string) => void,
      replyToId?: string
    ): Promise<boolean> => {
      const content = rawContent.trim()
      if (!content || !pool) return false
      const pk = peerPubkey.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk)) return false

      const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
      const parent = replyToId ? existingThread?.messages.find(m => m.id === replyToId) : undefined
      const target = parent && dmTargetId(parent)
      if (replyToId && !target) {
        onErrorRef.current?.('Cannot reply', 'This message has no shared ID in this conversation.')
        return false
      }
      const signer = identityManager.getKeyMaterialForGeohash(activeGeohash)
      const wipeGen = identityManager.getWipeGeneration()
      const chosenProtocol: DmProtocol =
        protocolOverride ??
        existingThread?.protocol ??
        (signer.mode === 'extension' ? 'nip17' : 'bitchat')

      const localMsgId = bytesToHex(crypto.getRandomValues(new Uint8Array(8)))
      onPublishedId?.(localMsgId)
      const nowMs = Date.now()
      const nowSec = Math.floor(nowMs / 1000)
      markPeerReadSync(pk, nowSec)

      const optimisticBase: DmMessage = {
        id: localMsgId,
        replyToId: target,
        peerPubkey: pk,
        senderPubkey: signer.pubkey,
        content,
        createdAt: nowSec,
        orderMs: nowMs,
        isOwn: true,
        protocol: chosenProtocol,
        deliveryStatus: 'sending',
      }

      const nick =
        existingThread?.peerNickname || presenceTracker.getNickname(pk) || `anon${pk.slice(-4)}`
      const handle = formatDisplayHandle(nick, pk)

      // Append optimistic message synchronously BEFORE entering FIFO queue so rapid sends appear in exact 1 -> 2 -> 3 order
      setThreads((prev) => {
        const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
        if (idx !== -1) {
          const lastOrder = getMaxOrderMs(prev[idx].messages)
          const optimistic: DmMessage = {
            ...optimisticBase,
            orderMs: Math.max(nowMs, lastOrder + 1),
          }
          const nextMsgs = [...prev[idx].messages, optimistic].sort(compareDmMessages)
          const tail = nextMsgs[nextMsgs.length - 1]
          const updated: DmThread = {
            ...prev[idx],
            peerPubkey: pk,
            messages: nextMsgs,
            lastMessageAt: tail.createdAt,
            lastPreview: formatDmPreview(tail),
            unreadCount: 0,
          }
          const copy = [...prev]
          copy[idx] = updated
          copy.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
          return copy
        }
        const created: DmThread = {
          peerPubkey: pk,
          peerNpub: encodeNpubSafe(pk),
          peerNickname: nick,
          peerDisplayHandle: handle,
          protocol: chosenProtocol,
          messages: [optimisticBase],
          unreadCount: 0,
          lastMessageAt: nowSec,
          lastPreview: formatDmPreview(optimisticBase),
        }
        return [created, ...prev]
      })

      const queueAttempt = (attempt: () => Promise<boolean>) =>
        dmSendQueueRef.current.enqueue(`dm:${pk}`, attempt, () => false)
      let discarded = false
      const isCancelled = () => discarded || chatRetries.isDiscarded(localMsgId)
      const onDiscard = () => {
        discarded = true
        removeUnconfirmedDm(pk, localMsgId)
      }
      let attemptNum = 0
      const attempt = async (): Promise<boolean> => {
        attemptNum += 1
        if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
        let failureStage: DeliveryFailureInfo['stage'] = 'network'
        let prePublishRejected: RelayRejectionDetail[] = []
        try {
          setThreads((prev) => prev.map((t) => t.peerPubkey.toLowerCase() === pk ? { ...t, messages: t.messages.map((m) =>
            m.id === localMsgId ? { ...m, deliveryStatus: 'sending', deliveryFailure: undefined } : m) } : t))
          const freshRelays = resolveDmPublishRelays()
          if (
            !(await pool.waitForChatRelay(freshRelays, {
              forceWake: attemptNum > 1,
              timeoutMs: 4500,
            }))
          ) {
            prePublishRejected = pool.getRelayDiagnosticReasons(freshRelays)
            throw new Error('No connected DM relay accepted the message.')
          }
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          failureStage = 'encrypt'
          const { event, protocol, wireId, orderMs } = await createEncryptedDmEvent({
            content,
            recipientPubkey: pk,
            signer,
            protocol: chosenProtocol,
            messageId: localMsgId,
            action: target ? { type: 'reply', targetId: target } : undefined,
          })
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          markWrapIdSeen(event.id, true)
          recordProfileSeenEventIds(identityManager.getMasterKeyMaterial().pubkey, [event.id])
          let wireAttempt = 0
          const dmEventBytes = JSON.stringify(event).length
          return await publishChatWire({
            rowId: localMsgId,
            publish: async (ack) => {
              wireAttempt += 1
              const publishRelays = resolveDmPublishRelays()
              if (wireAttempt > 1) {
                pool.ensureRelaysAlive(publishRelays, { staleMs: 5_000 })
                await pool.waitForChatRelay(publishRelays, { forceWake: true, timeoutMs: 4500 })
              }
              return await pool.publish(publishRelays, event, 6500, ack)
            },
            meta: () => ({
              eventKind: event.kind,
              eventCreatedAt: event.created_at,
              eventBytes: dmEventBytes,
              protocol: 'DM (NIP-59)',
            }),
            isCurrent: () => !isCancelled() && identityManager.getWipeGeneration() === wipeGen,
            queueRetry: (retry) => dmSendQueueRef.current.enqueue(`dm:${pk}`, retry, () => false),
            update: (deliveryStatus, _accepted, failure) => setThreads((prev) => prev.map((t) => {
              if (t.peerPubkey.toLowerCase() !== pk) return t
              const messages = t.messages.map((m) => {
                if (m.id !== localMsgId) return m
                const nextStatus = m.deliveryStatus === 'read' || m.deliveryStatus === 'delivered'
                  ? m.deliveryStatus : deliveryStatus
                return {
                  ...m, wireId, protocol, orderMs, createdAt: Math.floor(orderMs / 1000),
                  deliveryStatus: nextStatus,
                  deliveryFailure: nextStatus === 'failed' ? failure : undefined,
                }
              }).sort(compareDmMessages)
              const tail = messages.at(-1)
              return { ...t, protocol, messages, lastMessageAt: tail?.createdAt ?? 0,
                lastPreview: tail ? formatDmPreview(tail) : '' }
            }).sort((a, b) => b.lastMessageAt - a.lastMessageAt)),
            onSuccess: () => onNotifyPushPokeRef.current?.({
              recipientPubkeys: [pk],
              category: 'dm',
              eventId: localMsgId,
            }),
            onFailure: (reason) => onErrorRef.current?.('DM failed to publish', reason, localMsgId),
            onDiscard,
          })
        } catch (err) {
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          const failure = buildDeliveryFailureInfo({
            stage: failureStage,
            error: err,
            attemptCount: attemptNum,
            rejectedRelays: prePublishRejected,
            meta: { protocol: 'DM (NIP-59)' },
          })
          chatRetries.hold(localMsgId, () => queueAttempt(attempt), undefined, onDiscard)
          chatRetries.setFailure(localMsgId, failure)
          setThreads((prev) =>
            prev.map((t) => {
              if (t.peerPubkey.toLowerCase() !== pk) return t
              return {
                ...t,
                messages: t.messages.map((m) =>
                  m.id === localMsgId
                    ? { ...m, deliveryStatus: 'failed', deliveryFailure: failure }
                    : m
                ),
              }
            })
          )
          onErrorRef.current?.(
            'DM failed to send',
            failure.summary,
            localMsgId
          )
          return false
        }
      }
      return await queueAttempt(attempt)
    },
    [pool, identityManager, activeGeohash, presenceTracker, markPeerReadSync, markWrapIdSeen, removeUnconfirmedDm, resolveDmPublishRelays]
  )

  const sendDirectVoiceMemo = useCallback(
    async (
      peerPubkey: string,
      voiceMemoOrLoader: VoiceMemoAttachment | (() => Promise<VoiceMemoAttachment>),
      caption?: string,
      protocolOverride?: DmProtocol,
      replyToId?: string,
      optimisticAttachment?: VoiceMemoAttachment,
      onOptimisticReplaced?: () => void
    ): Promise<boolean> => {
      let releasedOptimistic = false
      const releaseOptimisticOnce = () => {
        if (releasedOptimistic) return
        releasedOptimistic = true
        onOptimisticReplaced?.()
      }

      if (!pool) {
        releaseOptimisticOnce()
        return false
      }
      const pk = peerPubkey.trim().toLowerCase()
      const cleanCaption = caption?.trim() ?? ''

      const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
      const parent = replyToId ? existingThread?.messages.find(m => m.id === replyToId) : undefined
      const target = parent && dmTargetId(parent)
      if (replyToId && !target) {
        releaseOptimisticOnce()
        onErrorRef.current?.('Cannot reply', 'This message has no shared ID in this conversation.')
        return false
      }
      markPeerReadSync(pk)
      const signer = identityManager.getKeyMaterialForGeohash(activeGeohash)
      const wipeGen = identityManager.getWipeGeneration()
      const chosenProtocol: DmProtocol =
        protocolOverride ??
        existingThread?.protocol ??
        (signer.mode === 'extension' ? 'nip17' : 'bitchat')

      const localMsgId = bytesToHex(crypto.getRandomValues(new Uint8Array(8)))

      const upsertVoiceRow = (voiceMemo: VoiceMemoAttachment) => {
        const nowMs = Date.now()
        const nowSec = Math.floor(nowMs / 1000)
        const msgBase: DmMessage = {
          id: localMsgId,
          replyToId: target,
          peerPubkey: pk,
          senderPubkey: signer.pubkey,
          content: cleanCaption,
          createdAt: nowSec,
          orderMs: nowMs,
          isOwn: true,
          protocol: chosenProtocol,
          voiceMemo,
          deliveryStatus: 'sending',
        }
        const currentThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
        const nick =
          currentThread?.peerNickname ||
          presenceTracker.getNickname(pk) ||
          `anon${pk.slice(-4)}`
        const handle = formatDisplayHandle(nick, pk)

        setThreads((prev) => {
          const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
          if (idx !== -1) {
            if (prev[idx].messages.some((m) => m.id === localMsgId)) return prev
            const lastOrder = getMaxOrderMs(prev[idx].messages)
            const placed: DmMessage = {
              ...msgBase,
              orderMs: Math.max(nowMs, lastOrder + 1),
            }
            const nextMsgs = [...prev[idx].messages, placed].sort(compareDmMessages)
            const tail = nextMsgs[nextMsgs.length - 1]
            const updated: DmThread = {
              ...prev[idx],
              peerPubkey: pk,
              messages: nextMsgs,
              lastMessageAt: tail.createdAt,
              lastPreview: formatDmPreview(tail),
              unreadCount: 0,
            }
            const copy = [...prev]
            copy[idx] = updated
            copy.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
            return copy
          }
          const created: DmThread = {
            peerPubkey: pk,
            peerNpub: encodeNpubSafe(pk),
            peerNickname: nick,
            peerDisplayHandle: handle,
            protocol: chosenProtocol,
            messages: [msgBase],
            unreadCount: 0,
            lastMessageAt: nowSec,
            lastPreview: formatDmPreview(msgBase),
          }
          return [created, ...prev]
        })
      }

      const initialVoiceMemo =
        optimisticAttachment ??
        (typeof voiceMemoOrLoader === 'function' ? undefined : voiceMemoOrLoader)
      let inserted = false
      if (initialVoiceMemo) {
        // Insert optimistic voice memo synchronously at 0ms BEFORE async encryption & Blossom upload
        upsertVoiceRow(initialVoiceMemo)
        inserted = true
      }

      let resolvedVoiceMemo: VoiceMemoAttachment | null =
        typeof voiceMemoOrLoader === 'function' ? null : voiceMemoOrLoader

      const queueAttempt = (fn: () => Promise<boolean>) =>
        dmSendQueueRef.current.enqueue(`dm:${pk}`, fn, () => {
          if (identityManager.getWipeGeneration() !== wipeGen) {
            releaseOptimisticOnce()
          }
          return false
        })

      let discarded = false
      const isCancelled = () => discarded || chatRetries.isDiscarded(localMsgId)
      const onDiscard = () => {
        discarded = true
        releaseOptimisticOnce()
        removeUnconfirmedDm(pk, localMsgId)
      }

      let attemptNum = 0
      const attempt = async (): Promise<boolean> => {
        attemptNum += 1
        if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) {
          releaseOptimisticOnce()
          return false
        }
        let failureStage: DeliveryFailureInfo['stage'] = resolvedVoiceMemo ? 'network' : 'upload'
        let prePublishRejected: RelayRejectionDetail[] = []
        try {
          if (inserted) {
            setThreads((prev) =>
              prev.map((t) =>
                t.peerPubkey.toLowerCase() === pk
                  ? {
                      ...t,
                      messages: t.messages.map((m) =>
                        m.id === localMsgId &&
                        m.deliveryStatus !== 'read' &&
                        m.deliveryStatus !== 'delivered' &&
                        m.deliveryStatus !== 'sent'
                          ? { ...m, deliveryStatus: 'sending', deliveryFailure: undefined }
                          : m
                      ),
                    }
                  : t
              )
            )
          }

          if (!resolvedVoiceMemo) {
            failureStage = 'upload'
            const loaded =
              typeof voiceMemoOrLoader === 'function'
                ? await voiceMemoOrLoader()
                : voiceMemoOrLoader
            if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) {
              releaseOptimisticOnce()
              return false
            }
            resolvedVoiceMemo = loaded
            if (inserted) {
              setThreads((prev) =>
                prev.map((t) => {
                  if (t.peerPubkey.toLowerCase() !== pk) return t
                  const messages = t.messages.map((m) =>
                    m.id === localMsgId ? { ...m, voiceMemo: loaded, content: cleanCaption } : m
                  )
                  const tail = messages.at(-1)
                  return {
                    ...t,
                    messages,
                    lastPreview: tail ? formatDmPreview(tail) : t.lastPreview,
                  }
                })
              )
              releaseOptimisticOnce()
            } else {
              upsertVoiceRow(loaded)
              inserted = true
            }
          }

          const voiceMemo = resolvedVoiceMemo
          const wireContent = encodeDmVoicePayload(voiceMemo, cleanCaption)
          failureStage = 'network'
          const freshRelays = resolveDmPublishRelays()
          if (
            !(await pool.waitForChatRelay(freshRelays, {
              forceWake: attemptNum > 1,
              timeoutMs: 4500,
            }))
          ) {
            prePublishRejected = pool.getRelayDiagnosticReasons(freshRelays)
            throw new Error('No connected DM relay accepted the message.')
          }
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          failureStage = 'encrypt'
          const { event, protocol, wireId, orderMs } = await createEncryptedDmEvent({
            content: wireContent,
            recipientPubkey: pk,
            signer,
            protocol: chosenProtocol,
            messageId: localMsgId,
            action: target ? { type: 'reply', targetId: target } : undefined,
          })
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          markWrapIdSeen(event.id, true)
          recordProfileSeenEventIds(identityManager.getMasterKeyMaterial().pubkey, [event.id])
          let wireAttempt = 0
          const dmVoiceBytes = JSON.stringify(event).length
          return await publishChatWire({
            rowId: localMsgId,
            publish: async (ack) => {
              wireAttempt += 1
              const publishRelays = resolveDmPublishRelays()
              if (wireAttempt > 1) {
                pool.ensureRelaysAlive(publishRelays, { staleMs: 5_000 })
                await pool.waitForChatRelay(publishRelays, { forceWake: true, timeoutMs: 4500 })
              }
              return await pool.publish(publishRelays, event, 6500, ack)
            },
            meta: () => ({
              eventKind: event.kind,
              eventCreatedAt: event.created_at,
              eventBytes: dmVoiceBytes,
              protocol: 'DM (NIP-59)',
            }),
            isCurrent: () => !isCancelled() && identityManager.getWipeGeneration() === wipeGen,
            queueRetry: (retry) => dmSendQueueRef.current.enqueue(`dm:${pk}`, retry, () => false),
            update: (deliveryStatus, _accepted, failure) =>
              setThreads((prev) =>
                prev
                  .map((t) => {
                    if (t.peerPubkey.toLowerCase() !== pk) return t
                    const messages = t.messages
                      .map((m) => {
                        if (m.id !== localMsgId) return m
                        const nextStatus =
                          m.deliveryStatus === 'read' || m.deliveryStatus === 'delivered'
                            ? m.deliveryStatus
                            : deliveryStatus
                        return {
                          ...m,
                          wireId,
                          protocol,
                          orderMs,
                          createdAt: Math.floor(orderMs / 1000),
                          voiceMemo,
                          content: cleanCaption,
                          deliveryStatus: nextStatus,
                          deliveryFailure: nextStatus === 'failed' ? failure : undefined,
                        }
                      })
                      .sort(compareDmMessages)
                    const tail = messages.at(-1)
                    return {
                      ...t,
                      protocol,
                      messages,
                      lastMessageAt: tail?.createdAt ?? 0,
                      lastPreview: tail ? formatDmPreview(tail) : '',
                    }
                  })
                  .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
              ),
            onSuccess: () =>
              onNotifyPushPokeRef.current?.({
                recipientPubkeys: [pk],
                category: 'dm',
                eventId: localMsgId,
              }),
            onFailure: (reason) =>
              onErrorRef.current?.('Encrypted voice DM failed', reason, localMsgId),
            onDiscard,
          })
        } catch (err) {
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) {
            releaseOptimisticOnce()
            return false
          }
          const failure = buildDeliveryFailureInfo({
            stage: failureStage,
            error: err,
            attemptCount: attemptNum,
            rejectedRelays: prePublishRejected,
            meta: { protocol: 'DM (NIP-59)' },
          })
          if (inserted) {
            chatRetries.hold(localMsgId, () => queueAttempt(attempt), undefined, onDiscard)
            chatRetries.setFailure(localMsgId, failure)
            setThreads((prev) =>
              prev.map((t) => {
                if (t.peerPubkey.toLowerCase() !== pk) return t
                return {
                  ...t,
                  messages: t.messages.map((m) =>
                    m.id === localMsgId &&
                    m.deliveryStatus !== 'read' &&
                    m.deliveryStatus !== 'delivered' &&
                    m.deliveryStatus !== 'sent'
                      ? { ...m, deliveryStatus: 'failed', deliveryFailure: failure }
                      : m
                  ),
                }
              })
            )
          }
          onErrorRef.current?.(
            'Encrypted voice DM error',
            failure.summary,
            inserted ? localMsgId : undefined
          )
          return false
        }
      }

      return await queueAttempt(attempt)
    },
    [pool, identityManager, activeGeohash, presenceTracker, markPeerReadSync, markWrapIdSeen, removeUnconfirmedDm, resolveDmPublishRelays]
  )

  const sendDirectImageAttachment = useCallback(
    async (
      peerPubkey: string,
      imageOrLoader: ImageAttachment | (() => Promise<ImageAttachment>),
      caption?: string,
      protocolOverride?: DmProtocol,
      replyToId?: string
    ): Promise<boolean> => {
      if (!pool) return false
      const pk = peerPubkey.trim().toLowerCase()
      const cleanCaption = caption?.trim() ?? ''

      const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
      const parent = replyToId ? existingThread?.messages.find(m => m.id === replyToId) : undefined
      const target = parent && dmTargetId(parent)
      if (replyToId && !target) {
        onErrorRef.current?.('Cannot reply', 'This message has no shared ID in this conversation.')
        return false
      }
      markPeerReadSync(pk)
      const signer = identityManager.getKeyMaterialForGeohash(activeGeohash)
      const wipeGen = identityManager.getWipeGeneration()
      const chosenProtocol: DmProtocol =
        protocolOverride ??
        existingThread?.protocol ??
        (signer.mode === 'extension' ? 'nip17' : 'bitchat')

      const localMsgId = bytesToHex(crypto.getRandomValues(new Uint8Array(8)))

      return await dmSendQueueRef.current.enqueue(
        `dm:${pk}`,
        async () => {
          if (identityManager.getWipeGeneration() !== wipeGen) return false
          let inserted = false
          let failureStage: DeliveryFailureInfo['stage'] = 'upload'
          try {
            const imageAttachment =
              typeof imageOrLoader === 'function' ? await imageOrLoader() : imageOrLoader
            if (identityManager.getWipeGeneration() !== wipeGen) return false

            const nowMs = Date.now()
            const nowSec = Math.floor(nowMs / 1000)
            const msgBase: DmMessage = {
              id: localMsgId,
              replyToId: target,
              peerPubkey: pk,
              senderPubkey: signer.pubkey,
              content: cleanCaption,
              createdAt: nowSec,
              orderMs: nowMs,
              isOwn: true,
              protocol: chosenProtocol,
              imageAttachment,
              deliveryStatus: 'sending',
            }
            const currentThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
            const nick =
              currentThread?.peerNickname ||
              presenceTracker.getNickname(pk) ||
              `anon${pk.slice(-4)}`
            const handle = formatDisplayHandle(nick, pk)

            inserted = true
            setThreads((prev) => {
              const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
              if (idx !== -1) {
                const lastOrder = getMaxOrderMs(prev[idx].messages)
                const placed: DmMessage = {
                  ...msgBase,
                  orderMs: Math.max(nowMs, lastOrder + 1),
                }
                const nextMsgs = [...prev[idx].messages, placed].sort(compareDmMessages)
                const tail = nextMsgs[nextMsgs.length - 1]
                const updated: DmThread = {
                  ...prev[idx],
                  peerPubkey: pk,
                  messages: nextMsgs,
                  lastMessageAt: tail.createdAt,
                  lastPreview: formatDmPreview(tail),
                  unreadCount: 0,
                }
                const copy = [...prev]
                copy[idx] = updated
                copy.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
                return copy
              }
              const created: DmThread = {
                peerPubkey: pk,
                peerNpub: encodeNpubSafe(pk),
                peerNickname: nick,
                peerDisplayHandle: handle,
                protocol: chosenProtocol,
                messages: [msgBase],
                unreadCount: 0,
                lastMessageAt: nowSec,
                lastPreview: formatDmPreview(msgBase),
              }
              return [created, ...prev]
            })

            let discarded = false
            const isCancelled = () => discarded || chatRetries.isDiscarded(localMsgId)
            const onDiscard = () => {
              discarded = true
              removeUnconfirmedDm(pk, localMsgId)
            }
            const wireContent = encodeDmImagePayload(imageAttachment, cleanCaption)
            failureStage = 'network'
            const freshRelays = resolveDmPublishRelays()
            await pool.waitForChatRelay(freshRelays, { forceWake: false, timeoutMs: 4500 })
            if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
            failureStage = 'encrypt'
            const { event, protocol, wireId, orderMs } = await createEncryptedDmEvent({
              content: wireContent,
              recipientPubkey: pk,
              signer,
              protocol: chosenProtocol,
              messageId: localMsgId,
              action: target ? { type: 'reply', targetId: target } : undefined,
            })
            if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
            markWrapIdSeen(event.id, true)
            recordProfileSeenEventIds(identityManager.getMasterKeyMaterial().pubkey, [event.id])
            let wireAttempt = 0
            const dmImageBytes = JSON.stringify(event).length
            return await publishChatWire({
              rowId: localMsgId,
              publish: async (ack) => {
                wireAttempt += 1
                const publishRelays = resolveDmPublishRelays()
                if (wireAttempt > 1) {
                  pool.ensureRelaysAlive(publishRelays, { staleMs: 5_000 })
                  await pool.waitForChatRelay(publishRelays, { forceWake: true, timeoutMs: 4500 })
                }
                return await pool.publish(publishRelays, event, 6500, ack)
              },
              meta: () => ({
                eventKind: event.kind,
                eventCreatedAt: event.created_at,
                eventBytes: dmImageBytes,
                protocol: 'DM (NIP-59)',
              }),
              isCurrent: () => !isCancelled() && identityManager.getWipeGeneration() === wipeGen,
              queueRetry: (retry) => dmSendQueueRef.current.enqueue(`dm:${pk}`, retry, () => false),
              update: (deliveryStatus, _accepted, failure) => setThreads((prev) => prev.map((t) => {
                if (t.peerPubkey.toLowerCase() !== pk) return t
                const messages = t.messages.map((m) => {
                  if (m.id !== localMsgId) return m
                  const nextStatus = m.deliveryStatus === 'read' || m.deliveryStatus === 'delivered'
                    ? m.deliveryStatus : deliveryStatus
                  return {
                    ...m, wireId, protocol, orderMs, createdAt: Math.floor(orderMs / 1000),
                    imageAttachment, content: cleanCaption,
                    deliveryStatus: nextStatus,
                    deliveryFailure: nextStatus === 'failed' ? failure : undefined,
                  }
                }).sort(compareDmMessages)
                const tail = messages.at(-1)
                return { ...t, protocol, messages, lastMessageAt: tail?.createdAt ?? 0,
                  lastPreview: tail ? formatDmPreview(tail) : '' }
              }).sort((a, b) => b.lastMessageAt - a.lastMessageAt)),
              onSuccess: () => onNotifyPushPokeRef.current?.({
                recipientPubkeys: [pk],
                category: 'dm',
                eventId: localMsgId,
              }),
              onFailure: (reason) => onErrorRef.current?.('Encrypted image DM failed', reason, localMsgId),
              onDiscard,
            })
          } catch (err) {
            if (chatRetries.isDiscarded(localMsgId) || identityManager.getWipeGeneration() !== wipeGen) return false
            const failure = buildDeliveryFailureInfo({
              stage: failureStage,
              error: err,
              attemptCount: 1,
              meta: { protocol: 'DM (NIP-59)' },
            })
            if (inserted) {
              chatRetries.setFailure(localMsgId, failure)
              setThreads((prev) =>
                prev.map((t) => {
                  if (t.peerPubkey.toLowerCase() !== pk) return t
                  return {
                    ...t,
                    messages: t.messages.map((m) =>
                      m.id === localMsgId
                        ? { ...m, deliveryStatus: 'failed', deliveryFailure: failure }
                        : m
                    ),
                  }
                })
              )
            }
            onErrorRef.current?.(
              'Encrypted image DM error',
              failure.summary,
              inserted ? localMsgId : undefined
            )
            return false
          }
        },
        () => false
      )
    },
    [pool, identityManager, activeGeohash, presenceTracker, markPeerReadSync, markWrapIdSeen, removeUnconfirmedDm, resolveDmPublishRelays]
  )

  const sendTorrentMessage = useCallback(
    async (
      peerPubkey: string,
      torrent: TorrentAttachment,
      caption?: string,
      replyToId?: string,
      protocolOverride?: DmProtocol
    ): Promise<boolean> => {
      if (!pool) return false
      const pk = peerPubkey.trim().toLowerCase()
      const cleanCaption = caption?.trim() ?? ''

      const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
      const parent = replyToId ? existingThread?.messages.find((m) => m.id === replyToId) : undefined
      const target = parent && dmTargetId(parent)
      if (replyToId && !target) {
        onErrorRef.current?.('Cannot reply', 'This message has no shared ID in this conversation.')
        return false
      }
      markPeerReadSync(pk)
      const signer = identityManager.getKeyMaterialForGeohash(activeGeohash)
      const wipeGen = identityManager.getWipeGeneration()
      const chosenProtocol: DmProtocol =
        protocolOverride ??
        existingThread?.protocol ??
        (signer.mode === 'extension' ? 'nip17' : 'bitchat')

      const localMsgId = bytesToHex(crypto.getRandomValues(new Uint8Array(8)))
      const localTorrent: TorrentAttachment = {
        ...torrent,
        senderPubkey: torrent.senderPubkey ?? signer.pubkey.toLowerCase(),
      }

      return await dmSendQueueRef.current.enqueue(
        `dm:${pk}`,
        async () => {
          if (identityManager.getWipeGeneration() !== wipeGen) return false
          let inserted = false
          let failureStage: DeliveryFailureInfo['stage'] = 'network'
          try {
            const nowMs = Date.now()
            const nowSec = Math.floor(nowMs / 1000)
            const msgBase: DmMessage = {
              id: localMsgId,
              replyToId: target,
              peerPubkey: pk,
              senderPubkey: signer.pubkey,
              content: cleanCaption,
              createdAt: nowSec,
              orderMs: nowMs,
              isOwn: true,
              protocol: chosenProtocol,
              torrentAttachment: localTorrent,
              deliveryStatus: 'sending',
            }
            const currentThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
            const nick =
              currentThread?.peerNickname ||
              presenceTracker.getNickname(pk) ||
              `anon${pk.slice(-4)}`
            const handle = formatDisplayHandle(nick, pk)

            inserted = true
            setThreads((prev) => {
              const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
              if (idx !== -1) {
                const lastOrder = getMaxOrderMs(prev[idx].messages)
                const placed: DmMessage = {
                  ...msgBase,
                  orderMs: Math.max(nowMs, lastOrder + 1),
                }
                const nextMsgs = [...prev[idx].messages, placed].sort(compareDmMessages)
                const tail = nextMsgs[nextMsgs.length - 1]
                const updated: DmThread = {
                  ...prev[idx],
                  peerPubkey: pk,
                  messages: nextMsgs,
                  lastMessageAt: tail.createdAt,
                  lastPreview: formatDmPreview(tail),
                  unreadCount: 0,
                }
                const copy = [...prev]
                copy[idx] = updated
                copy.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
                return copy
              }
              const created: DmThread = {
                peerPubkey: pk,
                peerNpub: encodeNpubSafe(pk),
                peerNickname: nick,
                peerDisplayHandle: handle,
                protocol: chosenProtocol,
                messages: [msgBase],
                unreadCount: 0,
                lastMessageAt: nowSec,
                lastPreview: formatDmPreview(msgBase),
              }
              return [created, ...prev]
            })

            let discarded = false
            const isCancelled = () => discarded || chatRetries.isDiscarded(localMsgId)
            const onDiscard = () => {
              discarded = true
              removeUnconfirmedDm(pk, localMsgId)
            }
            const wireContent = encodeDmTorrentPayload(localTorrent, cleanCaption)
            failureStage = 'network'
            const freshRelays = resolveDmPublishRelays()
            await pool.waitForChatRelay(freshRelays, { forceWake: false, timeoutMs: 4500 })
            if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
            failureStage = 'encrypt'
            const { event, protocol, wireId, orderMs } = await createEncryptedDmEvent({
              content: wireContent,
              recipientPubkey: pk,
              signer,
              protocol: chosenProtocol,
              messageId: localMsgId,
              action: target ? { type: 'reply', targetId: target } : undefined,
            })
            if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
            markWrapIdSeen(event.id, true)
            recordProfileSeenEventIds(identityManager.getMasterKeyMaterial().pubkey, [event.id])
            let wireAttempt = 0
            const dmTorrentBytes = JSON.stringify(event).length
            return await publishChatWire({
              rowId: localMsgId,
              publish: async (ack) => {
                wireAttempt += 1
                const publishRelays = resolveDmPublishRelays()
                if (wireAttempt > 1) {
                  pool.ensureRelaysAlive(publishRelays, { staleMs: 5_000 })
                  await pool.waitForChatRelay(publishRelays, { forceWake: true, timeoutMs: 4500 })
                }
                return await pool.publish(publishRelays, event, 6500, ack)
              },
              meta: () => ({
                eventKind: event.kind,
                eventCreatedAt: event.created_at,
                eventBytes: dmTorrentBytes,
                protocol: 'DM (NIP-59)',
              }),
              isCurrent: () => !isCancelled() && identityManager.getWipeGeneration() === wipeGen,
              queueRetry: (retry) => dmSendQueueRef.current.enqueue(`dm:${pk}`, retry, () => false),
              update: (deliveryStatus, _accepted, failure) =>
                setThreads((prev) =>
                  prev
                    .map((t) => {
                      if (t.peerPubkey.toLowerCase() !== pk) return t
                      const messages = t.messages
                        .map((m) => {
                          if (m.id !== localMsgId) return m
                          const nextStatus =
                            m.deliveryStatus === 'read' || m.deliveryStatus === 'delivered'
                              ? m.deliveryStatus
                              : deliveryStatus
                          return {
                            ...m,
                            wireId,
                            protocol,
                            orderMs,
                            createdAt: Math.floor(orderMs / 1000),
                            torrentAttachment: localTorrent,
                            content: cleanCaption,
                            deliveryStatus: nextStatus,
                            deliveryFailure: nextStatus === 'failed' ? failure : undefined,
                          }
                        })
                        .sort(compareDmMessages)
                      const tail = messages.at(-1)
                      return {
                        ...t,
                        protocol,
                        messages,
                        lastMessageAt: tail?.createdAt ?? 0,
                        lastPreview: tail ? formatDmPreview(tail) : '',
                      }
                    })
                    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
                ),
              onSuccess: () =>
                onNotifyPushPokeRef.current?.({
                  recipientPubkeys: [pk],
                  category: 'dm',
                  eventId: localMsgId,
                }),
              onFailure: (reason) =>
                onErrorRef.current?.('Encrypted file DM failed', reason, localMsgId),
              onDiscard,
            })
          } catch (err) {
            if (chatRetries.isDiscarded(localMsgId) || identityManager.getWipeGeneration() !== wipeGen) return false
            const failure = buildDeliveryFailureInfo({
              stage: failureStage,
              error: err,
              attemptCount: 1,
              meta: { protocol: 'DM (NIP-59)' },
            })
            if (inserted) {
              chatRetries.setFailure(localMsgId, failure)
              setThreads((prev) =>
                prev.map((t) => {
                  if (t.peerPubkey.toLowerCase() !== pk) return t
                  return {
                    ...t,
                    messages: t.messages.map((m) =>
                      m.id === localMsgId
                        ? { ...m, deliveryStatus: 'failed', deliveryFailure: failure }
                        : m
                    ),
                  }
                })
              )
            }
            onErrorRef.current?.(
              'Encrypted file DM error',
              failure.summary,
              inserted ? localMsgId : undefined
            )
            return false
          }
        },
        () => false
      )
    },
    [pool, identityManager, activeGeohash, presenceTracker, markPeerReadSync, markWrapIdSeen, removeUnconfirmedDm, resolveDmPublishRelays]
  )

  const sendDmReaction = useCallback(async (peer: string, messageId: string, emoji: string) => {
    const pk = peer.trim().toLowerCase()
    const thread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
    const parent = thread?.messages.find((m) => m.id === messageId)
    const targetId = parent && dmTargetId(parent)
    if (!pool || !thread || !parent || !targetId || !emoji || emoji.length > 32 || /\s/u.test(emoji)) return
    const signer = identityManager.getKeyMaterialForGeohash(activeGeohash)
    const sender = signer.pubkey.toLowerCase()
    if (parent.reactions?.some((r) => r.emoji === emoji && r.pubkeys.includes(sender))) return
    const key = JSON.stringify([pk, targetId, sender, emoji])
    const inflight = outgoingReactions.current
    if (inflight.has(key)) return
    const reaction: DmReactionUpdate = { peer: pk, target: targetId, sender, emoji, own: true }
    const wipeGen = identityManager.getWipeGeneration()
    const isCurrent = () => inflight.get(key) === reaction &&
      identityManager.getWipeGeneration() === wipeGen &&
      identityManager.getMasterKeyMaterial().pubkey.toLowerCase() === sender
    inflight.set(key, reaction)
    updateOptimisticReactions()
    try {
      const { event } = await createEncryptedDmEvent({ content: emoji, signer, recipientPubkey: pk,
        protocol: thread.protocol, action: { type: 'reaction', targetId } })
      if (!isCurrent()) return
      markWrapIdSeen(event.id, true)
      recordProfileSeenEventIds(identityManager.getMasterKeyMaterial().pubkey, [event.id])
      const freshRelays = resolveDmPublishRelays()
      await pool.waitForChatRelay(freshRelays, { timeoutMs: 4500 })
      if (!isCurrent()) return
      const result = await pool.publish(freshRelays, event, 6500)
      if (!isCurrent()) return
      if (!result.acceptedRelays.length) throw new Error('No DM relay accepted the encrypted reaction.')
      setThreads((prev) => applyDmReaction(prev, reaction))
    } catch (err) {
      if (isCurrent()) onErrorRef.current?.('Private reaction failed',
        err instanceof Error ? err.message : 'Unable to send reaction')
    } finally {
      if (inflight.get(key) === reaction) {
        inflight.delete(key)
        updateOptimisticReactions()
      }
    }
  }, [pool, identityManager, activeGeohash, updateOptimisticReactions, markWrapIdSeen, resolveDmPublishRelays])

  const clearThread = useCallback((peerPubkey: string) => {
    const pk = peerPubkey.trim().toLowerCase()
    if (!pk) return
    dropReactionsForPeer(pk)
    const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
    const maxThreadSec = getMaxThreadTimestampSec(existingThread)
    const clearSec = Math.max(
      dmClearedAtRef.current[pk] ?? 0,
      Math.floor(Date.now() / 1000),
      maxThreadSec
    )
    const nextClearedAt: Record<string, number> = {
      ...dmClearedAtRef.current,
      [pk]: clearSec,
    }
    dmClearedAtRef.current = nextClearedAt
    setDmClearedAt(nextClearedAt)
    saveDmClearedAt(nextClearedAt)
    const syncNext = threadsRef.current.map((t) =>
      t.peerPubkey.toLowerCase() === pk ? { ...t, peerPubkey: pk, messages: [], lastPreview: '', unreadCount: 0 } : t
    )
    threadsRef.current = syncNext
    persistThreads(syncNext)
    setThreads((prev) => {
      const next = prev.map((t) =>
        t.peerPubkey.toLowerCase() === pk ? { ...t, peerPubkey: pk, messages: [], lastPreview: '', unreadCount: 0 } : t
      )
      persistThreads(next)
      return next
    })
    markPeerReadSync(pk, clearSec)
  }, [dropReactionsForPeer, markPeerReadSync, persistThreads])

  const closeThread = useCallback((peerPubkey: string) => {
    const pk = peerPubkey.trim().toLowerCase()
    if (!pk) return
    dropReactionsForPeer(pk)
    const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
    const maxThreadSec = getMaxThreadTimestampSec(existingThread)
    const clearSec = Math.max(
      dmClearedAtRef.current[pk] ?? 0,
      Math.floor(Date.now() / 1000),
      maxThreadSec
    )
    const nextClearedAt: Record<string, number> = {
      ...dmClearedAtRef.current,
      [pk]: clearSec,
    }
    dmClearedAtRef.current = nextClearedAt
    setDmClearedAt(nextClearedAt)
    saveDmClearedAt(nextClearedAt)
    const syncNext = threadsRef.current.filter((t) => t.peerPubkey.toLowerCase() !== pk)
    threadsRef.current = syncNext
    persistThreads(syncNext)
    setThreads((prev) => {
      const next = prev.filter((t) => t.peerPubkey.toLowerCase() !== pk)
      persistThreads(next)
      return next
    })
    markPeerReadSync(pk, clearSec)
  }, [dropReactionsForPeer, markPeerReadSync, persistThreads])

  const mergeSyncedDmClearedAt = useCallback((remoteClearedAt: Record<string, number>): number => {
    const nextMap: Record<string, number> = { ...dmClearedAtRef.current }
    let changedCount = 0
    for (const [rawPk, rawTs] of Object.entries(remoteClearedAt)) {
      const pk = rawPk.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || typeof rawTs !== 'number' || !Number.isFinite(rawTs) || rawTs <= 0) {
        continue
      }
      const ts = Math.floor(rawTs)
      if ((nextMap[pk] ?? 0) < ts) {
        nextMap[pk] = ts
        changedCount += 1
      }
    }
    if (changedCount === 0) return 0
    dmClearedAtRef.current = nextMap
    setDmClearedAt(nextMap)
    saveDmClearedAt(nextMap)
    setThreads((prev) => {
      let mutated = false
      const next: DmThread[] = []
      for (const thread of prev) {
        const pk = thread.peerPubkey.toLowerCase()
        const cutoff = nextMap[pk] ?? 0
        if (cutoff <= 0) {
          next.push(thread)
          continue
        }
        const surviving = thread.messages.filter((m) => m.createdAt > cutoff)
        if (surviving.length === thread.messages.length) {
          next.push(thread)
          continue
        }
        mutated = true
        if (surviving.length > 0) {
          const tail = surviving[surviving.length - 1]
          const readCutoff = Math.max(cutoff, dmReadAtRef.current[pk] ?? 0)
          const newerIncoming = surviving.filter((m) => !m.isOwn && m.createdAt > readCutoff).length
          next.push({
            ...thread,
            messages: surviving,
            unreadCount: Math.min(thread.unreadCount, newerIncoming),
            lastMessageAt: tail.createdAt,
            lastPreview: formatDmPreview(tail),
          })
        }
      }
      if (mutated) {
        persistThreads(next)
        return next
      }
      return prev
    })
    return changedCount
  }, [persistThreads])

  const mergeSyncedDmReadAt = useCallback((remoteReadAt: Record<string, number>): number => {
    const nextMap: Record<string, number> = { ...dmReadAtRef.current }
    let changedCount = 0
    for (const [rawPk, rawTs] of Object.entries(remoteReadAt)) {
      const pk = rawPk.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || typeof rawTs !== 'number' || !Number.isFinite(rawTs) || rawTs <= 0) {
        continue
      }
      const ts = Math.floor(rawTs)
      if ((nextMap[pk] ?? 0) < ts) {
        nextMap[pk] = ts
        changedCount += 1
      }
    }
    if (changedCount === 0) return 0
    dmReadAtRef.current = nextMap
    setDmReadAt(nextMap)
    saveDmReadAt(nextMap)
    const reconcileThreads = (list: DmThread[]): { next: DmThread[]; mutated: boolean } => {
      let mutated = false
      const next = list.map((thread) => {
        const pk = thread.peerPubkey.toLowerCase()
        const cutoff = Math.max(nextMap[pk] ?? 0, dmClearedAtRef.current[pk] ?? 0)
        if (cutoff <= 0 || thread.unreadCount <= 0) return thread
        let newerIncoming = 0
        for (const m of thread.messages) {
          if (!m.isOwn && m.createdAt > cutoff) {
            newerIncoming += 1
          }
        }
        const nextUnread = Math.min(thread.unreadCount, newerIncoming)
        if (nextUnread === thread.unreadCount) return thread
        mutated = true
        return { ...thread, unreadCount: nextUnread }
      })
      return { next, mutated }
    }
    const syncReconciled = reconcileThreads(threadsRef.current)
    if (syncReconciled.mutated) {
      threadsRef.current = syncReconciled.next
      persistThreads(syncReconciled.next)
    }
    setThreads((prev) => {
      const res = reconcileThreads(prev)
      if (res.mutated) {
        persistThreads(res.next)
        return res.next
      }
      return prev
    })
    return changedCount
  }, [persistThreads])

  const mergeSyncedDmMessages = useCallback(
    (
      peerPubkey: string,
      incoming: DmMessage[],
      peerMeta?: { peerNickname?: string; protocol?: DmProtocol }
    ): number => {
      const pk = peerPubkey.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || incoming.length === 0) return 0
      if (blockedRef.current.has(pk)) return 0

      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const cutoffSec = dmClearedAtRef.current[pk] ?? 0
      const validIncoming: DmMessage[] = []
      for (const raw of incoming) {
        if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.createdAt !== 'number') {
          continue
        }
        if (isStuckMediaPlaceholder(raw) || isEphemeralPendingMessage(raw)) continue
        if (
          !raw.voiceMemo &&
          !raw.imageAttachment &&
          !raw.torrentAttachment &&
          parseInlineReactionControl(raw.content)
        ) {
          continue
        }
        if (cutoffSec > 0 && raw.createdAt <= cutoffSec) continue
        const senderPk = (raw.senderPubkey || '').toLowerCase()
        if (!/^[0-9a-f]{64}$/.test(senderPk)) continue
        if (blockedRef.current.has(senderPk)) continue
        const isOwn = senderPk === masterPk || Boolean(raw.isOwn)
        validIncoming.push({
          ...raw,
          peerPubkey: pk,
          senderPubkey: senderPk,
          isOwn,
          protocol: raw.protocol === 'nip17' ? 'nip17' : 'bitchat',
        })
      }
      const metaNick =
        peerMeta?.peerNickname && !isAutoAnonNickname(peerMeta.peerNickname)
          ? peerMeta.peerNickname.trim().slice(0, 32)
          : undefined

      const existingThread = threadsRef.current.find((t) => t.peerPubkey.toLowerCase() === pk)
      const shouldUpgradeNameOnly = Boolean(
        existingThread && metaNick && isAutoAnonNickname(existingThread.peerNickname)
      )

      if (validIncoming.length === 0 && !shouldUpgradeNameOnly) return 0

      const inboundById = new Map(validIncoming.map(m => [m.id, m]))
      const existingById = new Map(existingThread?.messages.map(m => [m.id, m]))
      const changes = validIncoming.filter(m => {
        const existing = existingById.get(m.id)
        return !existing || mergeDmMessageMetadata(existing, m) !== existing
      }).length
      if (!changes && !shouldUpgradeNameOnly) return 0

      setThreads((prev) => {
        const idx = prev.findIndex((t) => t.peerPubkey.toLowerCase() === pk)
        if (idx !== -1) {
          const existing = prev[idx]
          const seen = new Set(existing.messages.map(m => m.id))
          const toAdd = [...inboundById.values()].filter(m => !seen.has(m.id))
          const withMetadata = existing.messages.map(m => {
            const incoming = inboundById.get(m.id)
            return incoming ? mergeDmMessageMetadata(m, incoming) : m
          })
          const metadataChanged = withMetadata.some((m, i) => m !== existing.messages[i])
          const nextNick = pickBestPeerNickname(
            pk,
            metaNick,
            existing.peerNickname,
            presenceTracker.getNickname(pk)
          )
          const nameChanged = nextNick !== existing.peerNickname
          if (toAdd.length === 0 && !nameChanged && !metadataChanged) return prev

          if (toAdd.length === 0) {
            const copy = [...prev]
            copy[idx] = {
              ...existing,
              peerNickname: nextNick,
              peerDisplayHandle: formatDisplayHandle(nextNick, pk),
              messages: withMetadata,
            }
            return copy
          }

          const merged = [...withMetadata, ...toAdd].sort(compareDmMessages).slice(-150)
          const tail = merged[merged.length - 1]
          const updated: DmThread = {
            ...existing,
            peerNickname: nextNick,
            peerDisplayHandle: formatDisplayHandle(nextNick, pk),
            messages: merged,
            lastMessageAt: tail ? tail.createdAt : existing.lastMessageAt,
            lastPreview: tail ? formatDmPreview(tail) : existing.lastPreview,
          }
          const copy = [...prev]
          copy[idx] = updated
          copy.sort((a, b) => b.lastMessageAt - a.lastMessageAt)
          return copy
        }
        if (validIncoming.length === 0) return prev
        const sorted = [...validIncoming].sort(compareDmMessages).slice(-150)
        const tail = sorted[sorted.length - 1]
        const nick = pickBestPeerNickname(pk, metaNick, presenceTracker.getNickname(pk))
        const created: DmThread = {
          peerPubkey: pk,
          peerNpub: encodeNpubSafe(pk),
          peerNickname: nick,
          peerDisplayHandle: formatDisplayHandle(nick, pk),
          protocol: peerMeta?.protocol ?? tail?.protocol ?? 'bitchat',
          messages: sorted,
          unreadCount: 0,
          lastMessageAt: tail ? tail.createdAt : Math.floor(Date.now() / 1000),
          lastPreview: tail ? formatDmPreview(tail) : '',
        }
        return [created, ...prev].sort((a, b) => b.lastMessageAt - a.lastMessageAt)
      })
      return changes || Number(shouldUpgradeNameOnly)
    },
    [identityManager, presenceTracker]
  )

  const applySyncedDmPeerNames = useCallback(
    (namesByPubkey: Record<string, string>, opts?: { upgradeAnonOnly?: boolean }): number => {
      const cleanMap = new Map<string, string>()
      for (const [rawPk, rawName] of Object.entries(namesByPubkey)) {
        const pk = rawPk.trim().toLowerCase()
        if (!/^[0-9a-f]{64}$/.test(pk)) continue
        const cleanName = typeof rawName === 'string' ? rawName.trim().slice(0, 32) : ''
        if (isAutoAnonNickname(cleanName)) continue
        cleanMap.set(pk, cleanName)
      }
      if (cleanMap.size === 0) return 0

      let expectedCount = 0
      for (const t of threadsRef.current) {
        const incomingName = cleanMap.get(t.peerPubkey.toLowerCase())
        if (!incomingName) continue
        if (opts?.upgradeAnonOnly && !isAutoAnonNickname(t.peerNickname)) continue
        if (incomingName !== t.peerNickname) expectedCount += 1
      }

      setThreads((prev) => {
        let changed = false
        const next = prev.map((t) => {
          const incomingName = cleanMap.get(t.peerPubkey.toLowerCase())
          if (!incomingName) return t
          if (opts?.upgradeAnonOnly && !isAutoAnonNickname(t.peerNickname)) return t
          if (incomingName === t.peerNickname) return t
          changed = true
          return {
            ...t,
            peerNickname: incomingName,
            peerDisplayHandle: formatDisplayHandle(incomingName, t.peerPubkey),
          }
        })
        return changed ? next : prev
      })
      return expectedCount
    },
    []
  )

  const clearAllDms = useCallback(() => {
    if (seenWrapFlushTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(seenWrapFlushTimerRef.current)
      seenWrapFlushTimerRef.current = null
    }
    dmSendQueueRef.current.clearAll()
    processedWrapIdsRef.current.clear()
    reactionActionTsRef.current.clear()
    pendingReactions.current.clear()
    seenInlineReactionIdsRef.current.clear()
    pendingInlineReactionsRef.current.clear()
    outgoingReactions.current.clear()
    updateOptimisticReactions()
    dmClearedAtRef.current = {}
    setDmClearedAt({})
    saveDmClearedAt({})
    dmReadAtRef.current = {}
    setDmReadAt({})
    saveDmReadAt({})
    saveDmSeenWrapIds([])
    threadsRef.current = []
    persistThreads([])
    setThreads([])
  }, [persistThreads, updateOptimisticReactions])

  const sanitizedThreads = useMemo(
    () =>
      threads.map((t) =>
        blockedPubkeys.has(t.peerPubkey.toLowerCase())
          ? { ...t, unreadCount: 0, lastPreview: '' }
          : t
      ),
    [threads, blockedPubkeys]
  )

  const visibleDmThreads = useMemo(
    () => optimisticReactions.reduce((result, reaction) =>
      reaction.sender === reactionIdentity ? applyDmReaction(result, reaction) : result, sanitizedThreads),
    [optimisticReactions, reactionIdentity, sanitizedThreads],
  )

  const totalDmUnread = useMemo(
    () => sanitizedThreads.reduce((sum, t) => sum + t.unreadCount, 0),
    [sanitizedThreads]
  )

  return {
    dmThreads: sanitizedThreads,
    visibleDmThreads,
    dmClearedAt,
    dmReadAt,
    totalDmUnread,
    ensureThread,
    sendDirectMessage,
    sendDmReaction,
    discardFailedDm,
    sendDirectVoiceMemo,
    sendDirectImageAttachment,
    sendTorrentMessage,
    clearThread,
    closeThread,
    mergeSyncedDmClearedAt,
    mergeSyncedDmReadAt,
    mergeSyncedDmMessages,
    applySyncedDmPeerNames,
    flushDmPersistence,
    clearAllDms,
  }
}
