/// <reference lib="webworker" />

import { acceptSave, savePath, saveResponse } from './lib/streamSaveWorker.ts'
import { mediaPath, mediaRange } from './lib/mediaRange.ts'
import { CacheableResponsePlugin } from 'workbox-cacheable-response'
import { ExpirationPlugin } from 'workbox-expiration'
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst } from 'workbox-strategies'
import type { NotificationCategory, NotificationPayloadData } from './types/notifications.ts'
import { notificationAction, notificationRoute, routeId } from './lib/notificationRoute.ts'
import { readDisplaySettings, savePrivateAction } from './lib/notificationState.ts'
import { findDisplayedPush, normalizePokeId, normalizePushIdentifier, notificationTag, withNotificationLock } from './lib/pushDisplay.ts'

interface ManifestEntry {
  url: string
  revision: string | null
}

interface ExtendedNotificationOptions extends NotificationOptions {
  renotify?: boolean
  vibrate?: number[]
  actions?: Array<{ action: string; title: string; icon?: string }>
}

interface IncomingPushPayload {
  title?: string
  body?: string
  tag?: string
  badgeCount?: number
  forceShow?: boolean
  action?: string
  type?: string
  callId?: string
  data?: Partial<NotificationPayloadData>
}

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<string | ManifestEntry>
}

const swSelf = self

function getBasePath(): string {
  try {
    const scope = swSelf.registration?.scope
    if (scope) {
      const pathname = new URL(scope).pathname
      return pathname.endsWith('/') ? pathname : `${pathname}/`
    }
  } catch {
    // Fall back to root path
  }
  return '/'
}

const BASE_PATH = getBasePath()
const APP_ICON = `${BASE_PATH}icon-192.png`

// 1. Workbox precaching & offline caching (preserving all existing PWA offline capabilities)
cleanupOutdatedCaches()
precacheAndRoute(self.__WB_MANIFEST)

swSelf.addEventListener('message', acceptSave)
registerRoute(
  ({ sameOrigin, url }) => sameOrigin && url.pathname.startsWith(savePath),
  async ({ url }) => saveResponse(url.pathname)
)

// Only the tab playing this file can answer a range request. Never cache decrypted bytes.
registerRoute(
  ({ sameOrigin, url }) => sameOrigin && url.pathname.startsWith(mediaPath),
  async ({ request, event, url }) => {
    const id = (event as FetchEvent).clientId
    const client = id && await swSelf.clients.get(id)
    if (!client || !['audio', 'video'].includes(request.destination)) return new Response(null, { status: 404 })
    const ask = <T,>(start?: number, end?: number) => new Promise<T>((resolve, reject) => {
      const { port1, port2 } = new MessageChannel()
      const timer = setTimeout(() => { port1.close(); reject(new Error('Media request timed out.')) }, 45_000)
      port1.onmessage = e => {
        clearTimeout(timer)
        port1.close()
        if (e.data) resolve(e.data)
        else reject(new Error('Could not read encrypted media.'))
      }
      client.postMessage({ path: url.pathname, start, end }, [port2])
    })
    const { size, mime } = await ask<{ size: number; mime: string }>()
    if (!/^(audio|video)\/[a-z0-9-]+$/.test(mime)) return new Response(null, { status: 415 })
    const range = request.headers.get('Range')
    const span = mediaRange(range, size)
    if (!span) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } })
    let next = span.start
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const data = await ask<Uint8Array>(next, span.end)
        if (!data.length || next + data.length > span.end) throw new Error('Invalid media length.')
        controller.enqueue(data)
        next += data.length
        if (next === span.end) controller.close()
      },
    })
    return new Response(body, { status: range ? 206 : 200, headers: {
      'Cache-Control': 'no-store', 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes', 'Content-Length': String(span.end - span.start),
      ...(range ? { 'Content-Range': `bytes ${span.start}-${span.end - 1}/${size}` } : {}),
    } })
  }
)

registerRoute(
  new NavigationRoute(createHandlerBoundToURL(`${BASE_PATH}index.html`))
)

// Cache only detail actually visited (content-hashed, same-origin files). The
// precached overview keeps every world usable offline even on its first visit.
registerRoute(
  ({ sameOrigin, url }) => sameOrigin && /\/assets\/surface-[a-z]+-(512|1024)-[\w-]+\.webp$/.test(url.pathname),
  new CacheFirst({
    cacheName: 'solar-surface-details-v1',
    plugins: [new ExpirationPlugin({ maxEntries: 8, maxAgeSeconds: 30 * 24 * 60 * 60 })],
  })
)

// Zoom tiles are immutable by revision and fetched only for the world in view.
registerRoute(
  ({ sameOrigin, url }) => sameOrigin && /\/solar-tiles\/[a-z]+\/[a-f0-9]{16}\/[0-5]\/\d+\/\d+\.webp$/.test(url.pathname),
  new CacheFirst({
    cacheName: 'solar-surface-tiles-v1',
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({ maxEntries: 96, maxAgeSeconds: 30 * 24 * 60 * 60, purgeOnQuotaError: true }),
    ],
  }),
)

registerRoute(
  ({ url }) => /^https:\/\/fonts\.googleapis\.com\/.*/i.test(url.href),
  new CacheFirst({
    cacheName: 'google-fonts-stylesheets',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
)

registerRoute(
  ({ url }) => /^https:\/\/fonts\.gstatic\.com\/.*/i.test(url.href),
  new CacheFirst({
    cacheName: 'google-fonts-webfonts',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 30,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
)

registerRoute(
  ({ url }) =>
    /^https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/.*/i.test(
      url.href
    ),
  new CacheFirst({
    cacheName: 'esri-basemap-tiles',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 250,
        maxAgeSeconds: 60 * 60 * 24 * 7,
      }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
)

function encodeNotifyHash(payload: NotificationPayloadData, token?: string): string {
  try {
    const json = JSON.stringify({ payload: { ...payload, pokeId: undefined } })
    const bytes = new TextEncoder().encode(json)
    let binary = ''
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i])
    }
    const b64url = btoa(binary)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    return `${BASE_PATH}#notify=${b64url}${token ? `.${token}` : ''}`
  } catch {
    return BASE_PATH
  }
}

async function closeCallNotifications(callId?: string): Promise<void> {
  try {
    const list = await swSelf.registration.getNotifications()
    const exactTag = callId ? `agnostr-call-${callId}` : null
    for (const n of list) {
      const nTag = n.tag || ''
      const nData = (n.data || {}) as Partial<NotificationPayloadData>
      if (exactTag) {
        if (nTag === exactTag || nData.callId === callId) {
          n.close()
        }
      } else if (nTag.startsWith('agnostr-call') || nData.category === 'dm-call') {
        n.close()
      }
    }
  } catch {
    // Ignore restricted notification queries
  }
}

async function setBadgeSafe(count?: number): Promise<void> {
  try {
    const nav = swSelf.navigator
    if (!nav) return
    if (typeof count === 'number' && count > 0 && typeof nav.setAppBadge === 'function') {
      await nav.setAppBadge(Math.floor(count))
    } else if (count === undefined && typeof nav.setAppBadge === 'function') {
      await nav.setAppBadge()
    } else if (count === 0 && typeof nav.clearAppBadge === 'function') {
      await nav.clearAppBadge()
    }
  } catch {
    // Ignore unsupported badging API
  }
}

// Precache on install, but do not interrupt open sessions. With clients open,
// activation waits for their explicit update button (SKIP_WAITING) or closure.
swSelf.addEventListener('activate', (event) => {
  event.waitUntil(swSelf.clients.claim())
})

swSelf.addEventListener('message', (event) => {
  const data = event.data as { type?: string; callId?: string } | null
  if (!data || typeof data !== 'object') return

  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(swSelf.skipWaiting())
    return
  }

  if (data.type === 'CLOSE_CALL_NOTIFICATIONS') {
    event.waitUntil(closeCallNotifications(data.callId))
  }
})

/** Restrict worker forwards to this installation's same-origin scoped app windows.
 * Finding clients is best effort and must not prevent native delivery. */
async function getAppWindows(): Promise<WindowClient[]> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const scope = swSelf.registration.scope
    const windows = await Promise.race([
      swSelf.clients.matchAll({ type: 'window', includeUncontrolled: true }),
      new Promise<WindowClient[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), 250)
      }),
    ])
    return windows.filter((window) => window.url.startsWith(scope))
  } catch {
    return []
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}

function postToWindows(windows: WindowClient[], message: Record<string, unknown>): void {
  for (const window of windows) {
    try {
      window.postMessage(message)
    } catch {
      // A window may have detached after matchAll.
    }
  }
}

// A subscription rotation requires fresh account-authenticated registration.
swSelf.addEventListener('pushsubscriptionchange', (event: Event) => {
  const subscriptionChange = event as ExtendableEvent
  subscriptionChange.waitUntil(
    getAppWindows().then((windows) => postToWindows(windows, {
      type: 'agnostr:push-subscription-changed',
    }))
  )
})

type DisplayFailure = 'notification-permission-denied' | 'notification-display-failed'

async function showSwNotificationSafe(
  title: string,
  options: ExtendedNotificationOptions,
  data: NotificationPayloadData,
  keepPreview: boolean
): Promise<{ displayed: true } | { displayed: false; error: DisplayFailure }> {
  // A Web Push event must display a native notification on userVisibleOnly
  // platforms. An exact notification already displayed by the foreground app
  // can be replaced in place without alerting a second time. Neither focus,
  // unread badges nor matching conversation tags prove delivery of this event.
  const prior = await findDisplayedPush(swSelf.registration, data)
  const priorData = prior?.data as Partial<NotificationPayloadData> | undefined
  const usePriorText = keepPreview && (data.category !== 'dm' || priorData?.localDmPreview === true)
  const resolvedData: NotificationPayloadData = {
    ...data,
    tag: prior?.tag || options.tag,
    peerPubkey: normalizePushIdentifier(priorData?.peerPubkey) || data.peerPubkey,
    serverId: routeId(priorData?.serverId) || data.serverId,
    channelId: routeId(priorData?.channelId) || data.channelId,
    geohash: routeId(priorData?.geohash) || data.geohash,
    noteId: normalizePushIdentifier(priorData?.noteId) || data.noteId,
    deliveryEventId: normalizePushIdentifier(priorData?.deliveryEventId) || data.deliveryEventId,
    pokeId: normalizePokeId(priorData?.pokeId) || data.pokeId,
    ...(usePriorText && data.category === 'dm' ? { localDmPreview: true } : {}),
  }
  const display: ExtendedNotificationOptions = prior
    ? {
        ...options,
        body: usePriorText && prior.body ? prior.body : options.body,
        tag: prior.tag,
        data: resolvedData,
        renotify: false,
        vibrate: undefined,
        silent: true,
      }
    : options
  const displayTitle = usePriorText && prior?.title ? prior.title : title
  try {
    await swSelf.registration.showNotification(displayTitle, display)
    return { displayed: true }
  } catch (err) {
    // Some platforms reject actions, vibration, icons or other presentation hints.
    // Retry using the most portable options while retaining the click target.
    try {
      await swSelf.registration.showNotification(displayTitle, {
        body: display.body,
        tag: display.tag,
        data: display.data,
        ...(display.silent ? { silent: true } : {}),
      })
      return { displayed: true }
    } catch (fallbackError) {
      const permissionDenied = [err, fallbackError].some((failure) =>
        failure instanceof Error && failure.name === 'NotAllowedError'
      )
      return {
        displayed: false,
        error: permissionDenied ? 'notification-permission-denied' : 'notification-display-failed',
      }
    }
  }
}

function cleanText(value: unknown, limit = 160): string {
  if (typeof value !== 'string') return ''
  return Array.from(value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\s]+/gu, ' ').trim()).slice(0, limit).join('')
}

type Preferences = Awaited<ReturnType<typeof readDisplaySettings>>

function pushText(payload: IncomingPushPayload, data: NotificationPayloadData, prefs: Preferences) {
  const { category, geohash } = data
  const title = prefs?.showPreviews ? cleanText(payload.title, 90) : ''
  const body = prefs?.showPreviews ? cleanText(payload.body) : ''
  const labels: Partial<Record<NotificationCategory, string>> = {
    'agora-reply': 'New reply on Agora',
    'agora-mention': 'New mention on Agora',
    'agora-repost': 'New repost on Agora',
    'agora-like': 'New reaction on Agora',
    'agora-zap': 'New zap on Agora',
    'agora-follow': 'New follower on Agora',
  }
  switch (category) {
    case 'dm':
      // Only the receiving client can provide a decrypted preview with consent.
      return ['New Encrypted DM', 'Open Agnostr to read your private message.']
    case 'dm-call':
      return [title || `Incoming ${data.mediaType === 'video' ? 'video' : 'voice'} call`, 'Open Agnostr to respond.']
    case 'server-message':
    case 'server-call': {
      const groups = prefs?.showPreviews ? prefs.groups : []
      const matching = groups.filter(g => g.id === data.serverId || (g.groupId && g.groupId === data.serverId))
      const group = matching.length === 1 ? matching[0] : undefined
      const channel = group?.channels.find(c => c.id === data.channelId)
      const name = group && cleanText(group.name, 60)
      if (category === 'server-call') {
        return [name ? `${name} · Group call` : title || 'Group Call Active', 'Open the group to join the call.']
      }
      const room = name && channel ? `${name} · #${cleanText(channel.name, 48)}` : name
      const sender = title && title !== 'New Group Message' ? title : ''
      const activity = data.isMention ? 'New Direct Ping' : 'New Group Message'
      const heading = room && data.isMention ? `Direct ping · ${room}` : room
      const text = body || (data.isMention ? 'You were mentioned or received a reply.' : 'New message in one of your groups.')
      return [
        heading || (sender && !data.isMention ? sender : activity),
        sender && (room || data.isMention) ? `${sender} · ${text}` : text,
      ]
    }
    case 'geo-call':
      return [title || 'Bitchat Call Active', 'Open the channel to join the call.']
    case 'geo-message':
    case 'location-note': {
      const label = prefs?.showPreviews && geohash ? `#${cleanText(geohash.replace(/^topic:/, ''))}` : ''
      return [title.replace('#topic:', '#') || label || (category === 'location-note' ? 'New location note' : 'New Bitchat Message'),
        body || 'New activity on Bitchat.']
    }
    case 'agmail':
      return [title || 'New Agmail', 'Open Agnostr to read your encrypted mail.']
    case 'test':
      return ['Agnostr Test Push', 'This device received a Web Push test.']
    case 'activity':
      return ['Agnostr', 'Open Agnostr to check for new activity.']
    default:
      return [title || labels[category] || 'Agora', body || 'New activity on Agora.']
  }
}

async function receivePush(event: PushEvent) {
  let payload: IncomingPushPayload = {}
  try {
    const raw: unknown = event.data?.json()
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) payload = raw as IncomingPushPayload
  } catch {
    // A malformed packet still needs a visible, content-free notification.
  }
  const fields = payload.data
  const action = payload.action || payload.type
  const callId = routeId(payload.callId) || routeId(fields?.callId)
  const cancelled = action === 'call-cancel' || action === 'call-end'
  const data = notificationRoute({ ...fields, callId }) ?? { category: 'activity' }
  const { recipientPubkey, category } = data
  const testId = category === 'test' && typeof fields?.testId === 'string' &&
    /^[0-9a-f]{32}$/.test(fields.testId) ? fields.testId : undefined
  const [windows, prefs] = await Promise.all([getAppWindows(), readDisplaySettings(recipientPubkey)])
  const peer = data.peerPubkey
  const isUntrusted = peer && prefs?.trusted && !prefs.trusted.includes(peer)
  const filtered = prefs?.enabled === false || (peer && prefs?.blocked?.includes(peer)) ||
    (isUntrusted && (prefs?.strict || category === 'dm-call')) ||
    (category === 'dm-call' && prefs?.calls === false)
  if (category !== 'test' && !cancelled && filtered) {
    // A delayed push can arrive after a mute or block. Keep the required visible update quiet.
    const tag = 'agnostr-filtered'
    const neutral: NotificationPayloadData = { category: 'activity', tag }
    await showSwNotificationSafe('Agnostr', {
      tag, data: neutral, body: 'Activity hidden by your notification settings.', silent: true,
    }, neutral, false)
    return
  }
  const expired = category === 'dm-call' && typeof fields?.expiresAt === 'number' && fields.expiresAt <= Date.now()
  if (cancelled || expired) {
    if (cancelled && callId) postToWindows(windows, { type: 'agnostr-incoming-call-cancel', callId, recipientPubkey })
    const tag = notificationTag({ ...data, category: 'dm-call', callId }, callId ? `agnostr-call-${callId}` : 'agnostr-call-ended')
    const ended: NotificationPayloadData = { category: 'dm', peerPubkey: data.peerPubkey, recipientPubkey, tag }
    const result = await showSwNotificationSafe(expired ? 'Missed call' : 'Call ended', {
      tag, body: 'This call is no longer ringing.', icon: APP_ICON,
      silent: true, renotify: false, requireInteraction: false, data: ended,
    }, ended, false)
    if (!result.displayed) console.warn('[Agnostr Web Push] Could not update call', result.error)
    return
  }

  data.pokeId = normalizePokeId(fields?.pokeId)
  data.isMention = fields?.isMention === true
  const [title, body] = pushText(payload, data, prefs)
  const isTest = category === 'test'
  const isRing = category === 'dm-call' && Boolean(callId)
  const isRoomCall = category === 'server-call' || category === 'geo-call'
  const fallbackTag = isTest ? (testId ? `agnostr-test-${testId}` : 'agnostr-test')
    : isRing ? `agnostr-call-${callId}` : `agnostr-${category}`
  const tag = notificationTag(data, fallbackTag)
  data.tag = tag
  if (isRing) {
    data.expiresAt = Math.min(Date.now() + 45_000, typeof fields?.expiresAt === 'number' ? fields.expiresAt : Infinity)
    postToWindows(windows, {
      type: 'agnostr-incoming-call-ring', callId, mediaType: data.mediaType ?? 'audio',
      peerPubkey: data.peerPubkey, recipientPubkey, ts: Date.now(),
    })
  }
  if (!isTest && recipientPubkey) {
    postToWindows(windows, {
      type: 'agnostr-profile-push', recipientPubkey, category, title,
      deliveryEventId: data.deliveryEventId, ts: Date.now(),
    })
  }

  const silent = isRing ? prefs?.ringtone === false : prefs?.sound === false
  const vibrate = isRing ? [500, 220, 500, 220, 700] : isRoomCall ? [180, 90, 180] : [140, 80, 140]
  const actions = isRing && data.peerPubkey && recipientPubkey ? [
    { action: 'answer', title: 'Answer' },
    { action: 'decline', title: 'Decline' },
  ] : isRoomCall ? [{ action: 'open', title: 'Open' }] : undefined
  const options: ExtendedNotificationOptions = {
    body, tag, data, icon: APP_ICON, badge: `${BASE_PATH}notification-badge.svg`, renotify: !silent, actions,
    requireInteraction: isRing || isRoomCall,
    ...(silent ? { silent: true } : prefs?.vibration === false ? {} : { vibrate }),
  }
  const badge = !isTest && !windows.some(c => c.visibilityState === 'visible' && c.focused)
    ? setBadgeSafe(typeof payload.badgeCount === 'number' && Number.isFinite(payload.badgeCount)
      ? payload.badgeCount : undefined) : undefined
  const result = await withNotificationLock(data, () => showSwNotificationSafe(title, options, data,
    Boolean(category === 'dm' ? prefs?.dmPreviews : prefs?.showPreviews)))
  if (!result.displayed) console.warn('[Agnostr Web Push] Native notification could not be shown', { category, error: result.error })
  if (testId) {
    postToWindows(windows, {
      type: 'agnostr:push-test-receipt', testId, displayed: result.displayed,
      ...(!result.displayed ? { error: result.error } : {}),
    })
  }
  await badge
}

swSelf.addEventListener('push', event => event.waitUntil(receivePush(event)))

async function deliverClick(client: WindowClient, pending: ReturnType<typeof notificationAction>) {
  const channel = new MessageChannel()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const accepted = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), 800)
      channel.port1.onmessage = event => resolve(event.data === 'received')
    })
    if (pending.action !== 'decline') {
      const focused = await Promise.race([client.focus(), accepted])
      if (!focused) return false
    }
    client.postMessage({ type: 'AGNOSTR_NOTIFICATION_ACTION', ...pending }, [channel.port2])
    return await accepted
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    channel.port1.close()
  }
}

swSelf.addEventListener('notificationclick', event => {
  event.notification.close()
  const handleClick = async () => {
    const raw = event.notification.data
    const payload = notificationRoute(raw)
    if (!payload) return
    if (event.action === 'decline' && payload.category !== 'dm-call') return
    const stale = typeof raw.expiresAt === 'number' && raw.expiresAt <= Date.now()
    if (stale && event.action === 'decline') return
    const pending = notificationAction(payload, stale ? 'open' : event.action)
    if (event.action === 'decline' && pending.action !== 'decline') return
    const windows = await getAppWindows()
    const client = windows.find(c => c.focused) || windows.find(c => c.visibilityState === 'visible') || windows[0]
    if (client && typeof MessageChannel !== 'undefined' && await deliverClick(client, pending)) return
    if (event.action === 'decline') return
    const token = pending.action !== 'open' || payload.pokeId ? await savePrivateAction(pending) : undefined
    const url = new URL(encodeNotifyHash(payload, token), swSelf.registration.scope)
    await swSelf.clients.openWindow(url.href)
  }
  event.waitUntil(handleClick())
})
