import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { finalizeEvent, generateSecretKey, nip44, verifyEvent, type Event as NostrEvent } from 'nostr-tools'
import type { SecureGroupStateV2, ServerMessage } from '../types/servers.ts'
import { extractMentions, isEmoteContent } from './bitchatProtocol.ts'
import { chatWire } from './groupRepairStore.ts'
import {
  base64UrlDecodeV2, base64UrlEncodeV2, generateShortIdV2, getMemberRecord,
  canActorMutateMessage, isMemberMuted, parseV2ChannelEvent, type ParsedV2MessageMutation,
} from './secureGroupV2.ts'

// Relays only need to forward these while peers are connected.
export const KIND_GROUP_REPAIR = 21438
const maxPacket = 52000
const maxBatch = 12
const maxBytes = 14500
const encoder = new TextEncoder()
const hexId = /^[a-f0-9]{64}$/

export function groupRepairScope(state: SecureGroupStateV2) {
  const secret = base64UrlDecodeV2(state.epochHistory.find(e => e.epoch === state.epoch)?.secretB64 ?? '')
  if (!secret || secret.length !== 32) return null
  const context = JSON.stringify([state.id, state.founderPubkey, state.epoch])
  const bytes = hkdf(sha256, secret, encoder.encode('ag2:repair:v1'), encoder.encode(context), 48)
  return { key: bytes.slice(0, 32), tag: base64UrlEncodeV2(bytes.slice(32)) }
}

export type RepairScope = NonNullable<ReturnType<typeof groupRepairScope>>
export type RepairRequest = { op: 'ask'; channel: string; known: string[]; since: number; nonce: string }
type RepairResponse = { op: 'reply'; request: string; data: string }
type Packet = (RepairRequest | RepairResponse) & { rev: number }
type Opened = { id: string; sender: string; packet: Packet }

export function isRepairMember(state: SecureGroupStateV2, pk: string, at: number, epoch = state.epoch) {
  const member = getMemberRecord(state, pk)
  return !!member && !state.bannedPubkeys.includes(pk) && member.joinedEpoch <= epoch && member.joinedAt <= at
}

function signedPacket(scope: RepairScope, packet: Packet, key: Uint8Array, now: number) {
  const template = { kind: KIND_GROUP_REPAIR, created_at: now, tags: [['t', scope.tag]] }
  const signed = finalizeEvent({ ...template, content: JSON.stringify(packet) }, key)
  // Use a fresh relay identity so neither the channel name nor a member key is published.
  const content = nip44.v2.encrypt(JSON.stringify(signed), scope.key)
  const event = finalizeEvent({ ...template, content }, generateSecretKey())
  return { id: signed.id, event }
}

function checkedEvent(event: NostrEvent, scope: RepairScope, now: number) {
  if (!event || event.kind !== KIND_GROUP_REPAIR || !Number.isSafeInteger(event.created_at) ||
      event.created_at < now - 45 || event.created_at > now + 15 ||
      !Array.isArray(event.tags) || event.tags.length !== 1 || !Array.isArray(event.tags[0]) ||
      event.tags[0].length !== 2 || event.tags[0][0] !== 't' || event.tags[0][1] !== scope.tag ||
      typeof event.content !== 'string' || event.content.length > maxPacket ||
      !hexId.test(event.id) || !hexId.test(event.pubkey) || !/^[a-f0-9]{128}$/.test(event.sig)) return false
  const { id, pubkey, sig, kind, created_at, content, tags } = event
  return verifyEvent({ id, pubkey, sig, kind, created_at, content, tags })
}

export function openRepairPacket(scope: RepairScope, state: SecureGroupStateV2, event: NostrEvent,
  me: string, now: number): Opened | null {
  try {
    if (!isRepairMember(state, me, now) || !checkedEvent(event, scope, now)) return null
    const signed = JSON.parse(nip44.v2.decrypt(event.content, scope.key)) as NostrEvent
    if (!checkedEvent(signed, scope, now) || signed.created_at !== event.created_at ||
        signed.pubkey === me || !isRepairMember(state, signed.pubkey, signed.created_at)) return null
    const packet = JSON.parse(signed.content) as Packet
    if (packet.rev !== state.rev) return null
    if (packet.op === 'ask') {
      if (!state.channels.some(ch => ch.id === packet.channel) ||
          !Number.isSafeInteger(packet.since) || packet.since < 0 || packet.since > now + 15 ||
          !Array.isArray(packet.known) || packet.known.length > 144 ||
          !packet.known.every(id => typeof id === 'string' && /^[a-f0-9]{20}$/.test(id)) ||
          typeof packet.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(packet.nonce)) return null
    } else if (packet.op !== 'reply' || typeof packet.request !== 'string' ||
        !hexId.test(packet.request) || typeof packet.data !== 'string' || packet.data.length > 24000) return null
    return { id: signed.id, sender: signed.pubkey, packet }
  } catch {
    return null
  }
}

function recentMessages(rows: ServerMessage[]) {
  return rows.filter(row => hexId.test(row.id) && !row.decryptFailed && !row.isBlockedPlaceholder &&
    !row.isSystem && (!row.deliveryStatus || row.deliveryStatus === 'sent')).slice(-80)
}

export function buildRepairRequest(scope: RepairScope, state: SecureGroupStateV2, channel: string,
  rows: ServerMessage[], mutations: NostrEvent[], key: Uint8Array, now: number) {
  const messages = recentMessages(rows)
  const known = [...messages, ...mutations.slice(0, 64)].map(row => row.id.slice(0, 20))
  const since = messages.length === 80 ? Math.min(now, messages[0].createdAt) : 0
  return signedPacket(scope, { op: 'ask', rev: state.rev, channel, known, since, nonce: generateShortIdV2(16) }, key, now)
}

// Only the canonical epoch history can authorize a repair. Membership in an earlier
// epoch alone is insufficient after a kick and rejoin.
export async function verifyRepairOriginal(event: NostrEvent, state: SecureGroupStateV2, channel: string,
  participants: string[], now: number) {
  try {
    const wire = chatWire(event)
    if (!wire || wire.created_at > now + 15 || !verifyEvent(wire)) return null
    const parsed = await parseV2ChannelEvent(wire, { state, channelId: channel, ownPubkeys: new Set() })
    if (!parsed || !parsed.epoch || !state.channels.some(c => c.id === channel)) return null
    const epoch = parsed.epoch
    const start = state.epochHistory.find(ep => ep.epoch === epoch)?.startedAt
    if (start === undefined || wire.created_at < start || epoch > state.epoch ||
        ![...participants, wire.pubkey].every(pk => isRepairMember(state, pk, wire.created_at, epoch))) return null
    if ('op' in parsed) {
      if (parsed.at !== wire.created_at || !hexId.test(parsed.targetId)) return null
    } else if (isMemberMuted(state, wire.pubkey, wire.created_at) ||
        state.epochHistory.some(ep => ep.epoch > epoch && ep.startedAt < wire.created_at)) return null
    return { wire, parsed }
  } catch {
    return null
  }
}

export function applyGroupChanges(state: SecureGroupStateV2, target: ServerMessage,
  changes: ParsedV2MessageMutation[], blocked: Set<string>) {
  let next = target
  for (const change of changes) {
    if (change.targetId !== target.id || target.isSystem || target.isBlockedPlaceholder ||
        (target.epoch && change.epoch !== target.epoch) || blocked.has(change.actorPubkey) ||
        !canActorMutateMessage(state, change.actorPubkey, target.pubkey, change.op, change.at)) continue
    if (change.op === 'delete') return null
    if (change.text !== undefined && change.at >= (next.editedAt ?? 0)) {
      next = { ...next, content: change.text, isEmote: isEmoteContent(change.text),
        mentions: extractMentions(change.text), editedAt: change.at, editedBy: change.actorPubkey, editedByModerator: false }
    }
  }
  return next
}

export async function buildRepairResponse(scope: RepairScope, state: SecureGroupStateV2,
  request: RepairRequest, id: string, sender: string, me: string, rows: ServerMessage[],
  messages: NostrEvent[], mutations: NostrEvent[], blocked: (pk: string) => boolean, key: Uint8Array, now: number) {
  const excluded = new Set(request.known)
  const available = new Map(recentMessages(rows).map(m => [m.id, m]))
  const events: NostrEvent[] = []
  let bytes = 0
  let more = false
  let checks = 0
  for (const event of [...mutations, ...messages]) {
    if (event.created_at < request.since || excluded.has(event.id.slice(0, 20)) ||
        blocked(event.pubkey) || state.deletedMessageIds.includes(event.id)) continue
    const row = available.get(event.id)
    if (!row && !mutations.includes(event)) continue
    if (events.length === maxBatch || checks++ >= 24) { more = true; break }
    const original = await verifyRepairOriginal(event, state, request.channel, [sender, me], now)
    if (!original) continue
    const { wire, parsed } = original
    if ('op' in parsed) {
      const target = available.get(parsed.targetId)
      if (target && (!canActorMutateMessage(state, parsed.actorPubkey, target.pubkey, parsed.op, parsed.at) ||
          (target.epoch && target.epoch !== parsed.epoch))) continue
      if (parsed.op === 'edit' && !target) continue
      available.delete(parsed.targetId)
    } else if (!row || row.pubkey !== wire.pubkey || row.content !== parsed.content || row.editedAt ||
        state.messageEdits?.[row.id]) continue
    bytes += encoder.encode(JSON.stringify(wire)).length + 1
    if (bytes > maxBytes) { more = true; break }
    events.push(wire)
  }
  // A group member who can read the probe still cannot open another member's batch.
  const conversation = nip44.v2.utils.getConversationKey(key, sender)
  const data = nip44.v2.encrypt(JSON.stringify({ events, more }), conversation)
  return { ...signedPacket(scope, { op: 'reply', request: id, rev: state.rev, data }, key, now), count: events.length }
}

export function readRepairResponse(packet: RepairResponse, sender: string, key: Uint8Array) {
  try {
    const conversation = nip44.v2.utils.getConversationKey(key, sender)
    const decoded = JSON.parse(nip44.v2.decrypt(packet.data, conversation)) as { events: NostrEvent[]; more: boolean }
    if (!Array.isArray(decoded.events) || decoded.events.length > maxBatch || typeof decoded.more !== 'boolean') return null
    return decoded
  } catch {
    return null
  }
}
