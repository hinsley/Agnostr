import type { NotificationCategory, NotificationPayloadData, PendingNotificationAction } from '../types/notifications.ts'
import { normalizePokeId, normalizePushIdentifier } from './pushDisplay.ts'

const categories = new Set<NotificationCategory>([
  'dm', 'dm-call', 'server-message', 'server-call', 'geo-message', 'geo-call',
  'location-note', 'agmail', 'agora-reply', 'agora-mention', 'agora-like',
  'agora-repost', 'agora-zap', 'agora-follow', 'test', 'activity',
])

export function routeId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 256 && value.trim() &&
    !/\p{Cc}/u.test(value) ? value.trim() : undefined
}

export function notificationRoute(input: unknown): NotificationPayloadData | null {
  if (!input || typeof input !== 'object') return null
  const data = input as NotificationPayloadData
  const category = data.category
  if (!categories.has(category)) return null
  const recipientPubkey = normalizePushIdentifier(data.recipientPubkey)
  if (data.recipientPubkey != null && !recipientPubkey) return null
  const route: NotificationPayloadData = {
    category,
    recipientPubkey,
    deliveryEventId: normalizePushIdentifier(data.deliveryEventId),
    peerPubkey: normalizePushIdentifier(data.peerPubkey),
  }
  if (category === 'agmail') {
    route.pokeId = normalizePokeId(data.pokeId)
  } else if (category === 'dm-call') {
    route.callId = routeId(data.callId)
    if (data.mediaType === 'audio' || data.mediaType === 'video') route.mediaType = data.mediaType
  } else if (category === 'server-message' || category === 'server-call') {
    route.serverId = routeId(data.serverId)
    route.channelId = routeId(data.channelId)
  } else if (category === 'geo-message' || category === 'geo-call' || category === 'location-note') {
    route.geohash = routeId(data.geohash)
  } else if (category.startsWith('agora-')) {
    route.noteId = normalizePushIdentifier(data.noteId)
  }
  return route
}

export function notificationAction(payload: NotificationPayloadData, action: unknown): PendingNotificationAction {
  return {
    payload,
    action: payload.category === 'dm-call' && payload.callId && payload.peerPubkey && payload.recipientPubkey &&
      (action === 'answer' || action === 'answer-audio' || action === 'decline') ? action : 'open',
    receivedAt: Date.now(),
  }
}

const switchKey = 'agnostr:notification-profile-switch'

export function saveProfileNotification(pending: PendingNotificationAction) {
  try {
    sessionStorage.setItem(switchKey, JSON.stringify(pending))
  } catch {
    // Storage can be disabled by the browser.
  }
}

export function takeProfileNotification(pubkey: string): PendingNotificationAction | null {
  try {
    const raw = sessionStorage.getItem(switchKey)
    if (!raw) return null
    sessionStorage.removeItem(switchKey)
    const pending = JSON.parse(raw) as PendingNotificationAction
    const route = notificationRoute(pending.payload)
    const age = Date.now() - pending.receivedAt
    if (!route || route.recipientPubkey !== pubkey.toLowerCase() || !(age >= 0 && age < 90_000)) return null
    return { ...notificationAction(route, pending.action), receivedAt: pending.receivedAt }
  } catch {
    return null
  }
}
