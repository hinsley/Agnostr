import { chatOutbox } from './chatOutbox.ts'
import type { DeliveryFailureInfo, RelayRejectionDetail } from '../types/protocol.ts'

export type { DeliveryFailureInfo, RelayRejectionDetail }

type ChatRetryEntry = {
  retry: () => Promise<boolean>
  onConfirm?: () => void
  onDiscard?: () => void
}

const MAX_STORED_FAILURES = 250
const TRANSPORT_REASON_RE =
  /^(offline|not connected\b|connect timeout|timeout\b|socket closed\b|socket recycled|pool closed)/i
const PRE_SEND_NETWORK_REASON_RE = /^(offline|not connected\b|connect timeout)/i

// Hold callbacks for the current message view. The encrypted outbox owns durable retries.
export class ChatRetryRegistry {
  private readonly entries = new Map<string, ChatRetryEntry>()
  private readonly failures = new Map<string, DeliveryFailureInfo>()
  private readonly retrying = new Set<string>()
  private readonly discarded = new Set<string>()

  hold(
    id: string,
    retry: () => Promise<boolean>,
    onConfirm?: () => void,
    onDiscard?: () => void
  ) {
    this.discarded.delete(id)
    this.entries.delete(id)
    this.entries.set(id, { retry, onConfirm, onDiscard })
    if (this.entries.size > 250) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
  }

  has(id: string) { return this.entries.has(id) || (this === chatRetries && Boolean(chatOutbox.find(id))) }

  canDiscard(id: string) { return Boolean(this.entries.get(id)?.onDiscard || (this === chatRetries && chatOutbox.find(id))) }

  isDiscarded(id: string) { return this.discarded.has(id) }

  setFailure(id: string, info: DeliveryFailureInfo) {
    this.failures.delete(id)
    this.failures.set(id, info)
    if (this.failures.size > MAX_STORED_FAILURES) {
      const oldest = this.failures.keys().next().value
      if (oldest !== undefined) this.failures.delete(oldest)
    }
  }

  getFailure(id: string): DeliveryFailureInfo | undefined {
    return this.failures.get(id)
  }

  confirm(id: string) {
    const entry = this.entries.get(id)
    this.entries.delete(id)
    this.failures.delete(id)
    this.discarded.delete(id)
    entry?.onConfirm?.()
    if (this === chatRetries) chatOutbox.confirm(id)
  }

  discard(id: string): boolean {
    const entry = this.entries.get(id)
    this.entries.delete(id)
    this.failures.delete(id)
    this.retrying.delete(id)
    this.discarded.add(id)
    if (this.discarded.size > 500) {
      const oldest = this.discarded.values().next().value
      if (oldest !== undefined) this.discarded.delete(oldest)
    }
    const cancelled = this === chatRetries && chatOutbox.cancel(id)
    if (!entry) return cancelled
    entry.onDiscard?.()
    return true
  }

  clear() {
    this.entries.clear()
    this.failures.clear()
    this.retrying.clear()
    this.discarded.clear()
  }

  async retry(id: string): Promise<boolean> {
    if (this === chatRetries && chatOutbox.find(id)) return chatOutbox.retry(id)
    const attempt = this.entries.get(id)
    if (!attempt || this.retrying.has(id)) return false
    this.retrying.add(id)
    try {
      return await attempt.retry()
    } finally {
      this.retrying.delete(id)
    }
  }
}

export const chatRetries = new ChatRetryRegistry()
chatOutbox.getFailure = (id) => chatRetries.getFailure(id)
chatOutbox.onRemoved = (id) => { chatRetries.discard(id) }

export type PublishResult = {
  acceptedRelays: readonly string[]
  rejectedRelays: readonly { url?: string; reason: string }[]
}

export interface PublishWireMeta {
  eventKind?: number
  eventCreatedAt?: number
  eventBytes?: number
  protocol?: string
}

export interface BuildDeliveryFailureInput {
  stage: DeliveryFailureInfo['stage']
  summary?: string
  error?: unknown
  attemptCount?: number
  attemptedAt?: number
  rejectedRelays?: ReadonlyArray<{ url?: string; reason: string }>
  acceptedRelays?: readonly string[]
  meta?: PublishWireMeta
  online?: boolean
}

type DeliveryStatus = 'sending' | 'sent' | 'failed'

export function classifyDeliveryFailureHint(
  info: Pick<DeliveryFailureInfo, 'stage' | 'online' | 'summary' | 'rejectedRelays'>
): string | undefined {
  if (info.online === false) {
    return 'Your device appears offline. Reconnect to the internet and tap Retry.'
  }

  const corpus = [
    ...info.rejectedRelays.map((r) => r.reason),
    info.summary,
  ]
    .filter(Boolean)
    .join('\n')

  if (info.stage === 'encrypt') {
    if (/missing group encryption key|re-join via invite/i.test(corpus)) {
      return 'This device is missing the group encryption key. Sync from another device or re-join via invite.'
    }
    return 'Failed to encrypt the message locally before sending. Check your identity or group key and tap Retry.'
  }

  if (info.stage === 'sign') {
    return 'Event signing failed or was cancelled. Check your signer extension or local key and tap Retry.'
  }

  if (info.stage === 'upload') {
    return 'Media upload failed on your Blossom servers. Check your connection or Blossom server settings and tap Retry.'
  }

  if (/auth-required|nip-?42/i.test(corpus)) {
    return 'Relay requires NIP-42 authentication. Unlock signing or add an open relay in Settings → Relays.'
  }

  if (
    /restricted|blocked|not allowed|not permitted|\bwot\b|web of trust|allowlist|whitelist|paid|membership|\bpubkey\b/i.test(
      corpus
    )
  ) {
    return 'Relay rejected your pubkey or requires membership/WoT access. Add an open relay in Settings → Relays.'
  }

  if (/rate[- ]?limit|too fast|quota|slow down|too many|throttle/i.test(corpus)) {
    return 'Relay rate-limited this send. Wait a few seconds and tap Retry.'
  }

  if (/\bpow\b|proof[- ]?of[- ]?work|difficulty|leading zero/i.test(corpus)) {
    return 'Relay requires NIP-13 Proof-of-Work. Enable PoW in Settings and tap Retry.'
  }

  if (/timestamp|created_at|future|clock|too old|expired|drift/i.test(corpus)) {
    return 'Relay rejected the event timestamp. Verify your device clock is accurate and tap Retry.'
  }

  if (
    /too large|too big|max[- ]?(size|length|content|bytes|event)|payload.*large|exceed.*(size|limit|length)|content length/i.test(
      corpus
    )
  ) {
    return 'Message exceeds the relay size limit. Shorten the message or share large files via media/P2P.'
  }

  if (/\binvalid\b|bad sig|signature|verify|malformed/i.test(corpus)) {
    return 'Relay rejected the event signature or format. Check your signer and clock, then try again.'
  }

  if (/\boffline\b|network.*down|no internet/i.test(corpus)) {
    return 'Your device appears offline. Reconnect to the internet and tap Retry.'
  }

  const allTransport =
    info.rejectedRelays.length > 0 &&
    info.rejectedRelays.every((r) => TRANSPORT_REASON_RE.test(r.reason))

  if (allTransport || info.stage === 'network') {
    return 'No configured relay responded in time. Check your connection or Settings → Relays, then tap Retry.'
  }

  if (info.rejectedRelays.length > 0) {
    return 'All targeted relays rejected this event. Inspect per-relay reasons below or add another relay in Settings → Relays.'
  }

  return undefined
}

export function buildDeliveryFailureInfo(input: BuildDeliveryFailureInput): DeliveryFailureInfo {
  const online =
    input.online !== undefined
      ? input.online
      : typeof navigator !== 'undefined'
        ? navigator.onLine
        : undefined

  const rejectedRelays: RelayRejectionDetail[] = (input.rejectedRelays ?? []).map((entry) => ({
    url: entry.url?.trim() || 'relay',
    reason: entry.reason || 'rejected',
  }))

  const acceptedRelays =
    input.acceptedRelays && input.acceptedRelays.length > 0
      ? [...input.acceptedRelays]
      : undefined

  let stage: DeliveryFailureInfo['stage'] = input.stage
  if (
    stage === 'relay' &&
    (online === false ||
      (rejectedRelays.length > 0 &&
        rejectedRelays.every((r) => PRE_SEND_NETWORK_REASON_RE.test(r.reason))))
  ) {
    stage = 'network'
  }

  let summary = input.summary?.trim() || ''
  if (!summary && input.error !== undefined) {
    summary =
      input.error instanceof Error
        ? input.error.message.trim()
        : typeof input.error === 'string'
          ? input.error.trim()
          : ''
  }
  if (!summary && rejectedRelays.length > 0) {
    const explicitRejection = rejectedRelays.find((r) => !TRANSPORT_REASON_RE.test(r.reason))
    summary = explicitRejection?.reason || rejectedRelays[0].reason
  }
  if (!summary) {
    summary =
      online === false
        ? 'Device is offline.'
        : 'No connected relay accepted the message.'
  }

  const info: DeliveryFailureInfo = {
    summary,
    stage,
    attemptedAt: input.attemptedAt ?? Date.now(),
    attemptCount: Math.max(1, Math.trunc(input.attemptCount ?? 1)),
    ...(input.meta?.eventKind !== undefined ? { eventKind: input.meta.eventKind } : {}),
    ...(input.meta?.eventCreatedAt !== undefined ? { eventCreatedAt: input.meta.eventCreatedAt } : {}),
    ...(input.meta?.eventBytes !== undefined ? { eventBytes: input.meta.eventBytes } : {}),
    ...(input.meta?.protocol ? { protocol: input.meta.protocol } : {}),
    ...(online !== undefined ? { online } : {}),
    rejectedRelays,
    ...(acceptedRelays ? { acceptedRelays } : {}),
  }

  const hint = classifyDeliveryFailureHint(info)
  if (hint) {
    info.hint = hint
  }

  return info
}

/** Owns the retry after signing, including a lost ACK or a late relay echo. */
export async function publishChatWire(opts: {
  rowId: string
  publish: (onAccepted: (count: number) => void) => Promise<PublishResult>
  isCurrent: () => boolean
  update: (status: DeliveryStatus, accepted: number, failure?: DeliveryFailureInfo) => void
  queueRetry: (attempt: () => Promise<boolean>) => Promise<boolean>
  meta?: () => PublishWireMeta
  onSuccess?: () => void
  onFailure: (reason: string, failure: DeliveryFailureInfo) => void
  onDiscard?: () => void
}): Promise<boolean> {
  const { rowId, publish, isCurrent, update, queueRetry, meta, onSuccess, onFailure, onDiscard } = opts
  let echoed = false
  let discarded = false
  let attemptCount = chatRetries.getFailure(rowId)?.attemptCount ?? 0
  const isCancelled = () => discarded || chatRetries.isDiscarded(rowId)
  const run = async (): Promise<boolean> => {
    if (isCancelled() || !isCurrent()) {
      if (!isCancelled()) chatRetries.confirm(rowId)
      return false
    }
    if (echoed) return true // an echo arrived while the retry was queued
    attemptCount += 1
    update('sending', 0)
    let result: PublishResult
    let publishError: unknown
    try {
      result = await publish((accepted) => {
        if (isCancelled() || !isCurrent()) return
        chatRetries.confirm(rowId)
        update('sent', accepted)
      })
    } catch (error) {
      publishError = error
      result = {
        acceptedRelays: [],
        rejectedRelays: [],
      }
    }
    if (isCancelled() || !isCurrent()) return false
    const accepted = result.acceptedRelays.length + result.rejectedRelays.filter(({ reason }) => /^duplicate:/i.test(reason)).length
    if (accepted > 0 || echoed) {
      chatRetries.confirm(rowId)
      update('sent', accepted)
      onSuccess?.()
      return true
    }
    const failure = buildDeliveryFailureInfo({
      stage: publishError !== undefined ? 'network' : 'relay',
      error: publishError,
      attemptCount,
      rejectedRelays: result.rejectedRelays,
      acceptedRelays: result.acceptedRelays,
      meta: meta ? meta() : undefined,
    })
    chatRetries.setFailure(rowId, failure)
    update('failed', 0, failure)
    onFailure(failure.summary, failure)
    return false
  }
  const handleDiscard = onDiscard
    ? () => {
        if (discarded) return
        discarded = true
        onDiscard()
      }
    : undefined
  chatRetries.hold(rowId, () => queueRetry(run), () => { echoed = true }, handleDiscard)
  return run()
}

export function isUnconfirmed(row: { id: string; deliveryStatus?: string }): boolean {
  return row.id.startsWith('pending-') || row.deliveryStatus === 'sending' || row.deliveryStatus === 'failed'
}

export function compareConfirmedChat(a: { id: string; createdAt: number }, b: { id: string; createdAt: number }): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function acceptChatEcho<
  T extends { id: string; createdAt: number; deliveryStatus?: string; deliveryFailure?: unknown },
>(
  prev: readonly T[], received: T
): T[] | null {
  const found = prev.find(row => row.id === received.id)
  if (!found || !isUnconfirmed(found)) return null
  chatRetries.confirm(received.id)
  return prev.map(row => {
    if (row.id !== received.id) return row
    const next = { ...row, createdAt: received.createdAt, deliveryStatus: 'sent' }
    if ('deliveryFailure' in next) delete next.deliveryFailure
    return next
  })
}
