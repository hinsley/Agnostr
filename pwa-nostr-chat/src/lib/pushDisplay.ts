import type { NotificationPayloadData } from '../types/notifications.ts'

/** Only exact, authenticated delivery IDs can match an already displayed notification.
 * A room tag, sender, thread or referenced note ID alone never establishes a match. */
export function normalizePushIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
    ? value.toLowerCase()
    : undefined
}

export function normalizePokeId(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:amail-[a-z0-9]{1,16}-)?[a-f0-9]{16}$/.test(value)
    ? value : undefined
}

export function notificationTag(data: NotificationPayloadData, fallback: string): string {
  const { category, recipientPubkey, peerPubkey, serverId, channelId, geohash, callId } = data
  const profile = normalizePushIdentifier(recipientPubkey)?.slice(0, 16)
  if (!profile) return fallback
  const prefix = `agnostr-${profile}-${category}-`
  if (category === 'dm-call' && peerPubkey && callId) return `agnostr-call-${profile}-${peerPubkey.slice(0, 16)}-${callId}`
  if (category === 'dm' && peerPubkey) return prefix + peerPubkey
  if (category === 'agmail') return prefix + (data.pokeId || peerPubkey || fallback)
  if (serverId) return prefix + JSON.stringify([serverId, channelId || ''])
  if (geohash) return prefix + geohash
  if (category.startsWith('agora-')) return prefix + (data.noteId || peerPubkey || fallback)
  if (category === 'dm') return prefix + (data.deliveryEventId || 'encrypted')
  return fallback
}

// A sender's random message ID is meaningful only for that sender and recipient.
// An anonymous wrap can match only the outer event verified by the receiving client.
export async function findDisplayedPush(
  registration: Pick<ServiceWorkerRegistration, 'getNotifications'>,
  target: NotificationPayloadData,
  timeoutMs = 250
): Promise<Notification | undefined> {
  const deliveryEventId = normalizePushIdentifier(target.deliveryEventId)
  const recipientPubkey = normalizePushIdentifier(target.recipientPubkey)
  const sender = normalizePushIdentifier(target.peerPubkey)
  const pokeId = sender && normalizePokeId(target.pokeId)
  const callId = sender && target.category === 'dm-call' && target.callId
  if (!recipientPubkey || !(deliveryEventId || pokeId || callId) || typeof registration.getNotifications !== 'function') {
    return undefined
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pending = registration.getNotifications()
    const existing = await Promise.race([
      pending,
      new Promise<Notification[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs)
      }),
    ])
    return existing.find((item) => {
      const data = item.data as NotificationPayloadData | null
      if (!item.tag || data?.category !== target.category ||
          normalizePushIdentifier(data.recipientPubkey) !== recipientPubkey) return false
      const peer = normalizePushIdentifier(data.peerPubkey)
      if (peer && sender && peer !== sender) return false
      if (deliveryEventId && normalizePushIdentifier(data.deliveryEventId) === deliveryEventId) return true
      return sender === peer && Boolean((pokeId && data.pokeId === pokeId) || (callId && data.callId === callId))
    })
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Link a freshly decrypted DM to its verified outer event without storing
 * that association in DM history or device sync. The wrap ID is not the
 * decrypted message/rumor ID. Old cached messages intentionally lack it. */
const liveDmTransport = new WeakMap<object, { deliveryEventId: string; recipientPubkey: string }>()

export function rememberLiveDmPush(message: object, eventId: string, recipient: string): void {
  const deliveryEventId = normalizePushIdentifier(eventId)
  const recipientPubkey = normalizePushIdentifier(recipient)
  if (deliveryEventId && recipientPubkey) {
    liveDmTransport.set(message, { deliveryEventId, recipientPubkey })
  }
}

export function getLiveDmPush(message: object): {
  deliveryEventId: string
  recipientPubkey: string
} | undefined {
  return liveDmTransport.get(message)
}

// A relay event and a push can arrive together in separate processes. Keep the
// lookup and display together so both cannot conclude that no alert exists.
export async function withNotificationLock<T>(data: NotificationPayloadData, show: () => Promise<T>): Promise<T> {
  if (!data.recipientPubkey || !(data.deliveryEventId || data.pokeId || data.callId) ||
      typeof navigator === 'undefined' || !navigator.locks?.request) return show()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 700)
  let started = false
  try {
    return await navigator.locks.request(`agnostr-notify-${data.recipientPubkey}-${data.category}`,
      { signal: controller.signal }, () => {
        started = true
        clearTimeout(timer)
        return show()
      })
  } catch (err) {
    if (started) throw err
    return show()
  } finally {
    clearTimeout(timer)
  }
}
