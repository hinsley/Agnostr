import { verifyNip98Request } from './nip98.ts'
import { runNostrPushCron } from './nostrCron.ts'
import { addCounts, emptyCounts, queueJobs, type Target } from './delivery.ts'
export { PushDelivery } from './delivery.ts'
import {
  aliasKeyForPubkey,
  DEFAULT_PUSH_PREFERENCES,
  MAX_ALIAS_PUBKEYS,
  MAX_DEVICES_PER_PUBKEY,
  subKeyForPubkey,
  type Env,
  type IncomingPushPayload,
  type PokeCategory,
  type PushFilterMode,
  type StoredDeviceSubscription,
  type StoredPushPreferences,
  type StoredUserRecord,
  type WebPushSubscriptionJSON,
} from './types.ts'
import { sendWebPushNotification, sha256Hex } from './webpush.ts'

type ProfileAwarePushPayload = Omit<IncomingPushPayload, 'data'> & {
  data?: NonNullable<IncomingPushPayload['data']> & { recipientPubkey?: string }
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  })
}

function isHex64(val: unknown): val is string {
  return typeof val === 'string' && /^[0-9a-f]{64}$/i.test(val)
}

function normalizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, maxLen)
    if (clean && !out.includes(clean)) {
      out.push(clean)
      if (out.length >= maxItems) break
    }
  }
  return out
}

function normalizeAliasPubkeys(raw: unknown, masterPubkey: string): string[] {
  if (!Array.isArray(raw)) return []
  const master = masterPubkey.toLowerCase()
  const out: string[] = []
  for (const item of raw) {
    if (!isHex64(item)) continue
    const clean = item.toLowerCase()
    if (clean === master || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= MAX_ALIAS_PUBKEYS) break
  }
  return out
}

function parseFilterOrBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase()
    if (clean === 'off' || clean === 'false' || clean === 'none') return false
    if (clean === 'all' || clean === 'mentions' || clean === 'true') return true
  }
  return fallback
}

function parseFilterMode(raw: unknown, fallback: PushFilterMode): PushFilterMode {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase()
    if (clean === 'all') return 'all'
    if (clean === 'mentions' || clean === 'pings') return 'mentions'
    if (clean === 'off' || clean === 'false' || clean === 'none') return 'off'
  }
  if (raw === true) return 'mentions'
  if (raw === false) return 'off'
  return fallback
}

function normalizePreferences(raw: unknown): StoredPushPreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PUSH_PREFERENCES }
  const obj = raw as Record<string, unknown>
  const dms = parseFilterOrBool(obj.dms, DEFAULT_PUSH_PREFERENCES.dms)
  const agmail =
    obj.agmail !== undefined
      ? parseFilterOrBool(obj.agmail, DEFAULT_PUSH_PREFERENCES.agmail)
      : obj.dms !== undefined
        ? dms
        : DEFAULT_PUSH_PREFERENCES.agmail
  const agmailCcBcc =
    obj.agmailCcBcc !== undefined
      ? parseFilterOrBool(obj.agmailCcBcc, DEFAULT_PUSH_PREFERENCES.agmailCcBcc)
      : agmail
  return {
    dms,
    agmail,
    agmailCcBcc,
    directPings: parseFilterOrBool(obj.directPings, DEFAULT_PUSH_PREFERENCES.directPings),
    dmCallRinging: parseFilterOrBool(obj.dmCallRinging, DEFAULT_PUSH_PREFERENCES.dmCallRinging),
    serverMessages: parseFilterMode(
      obj.serverMessages,
      DEFAULT_PUSH_PREFERENCES.serverMessages
    ),
    serverCalls: parseFilterOrBool(obj.serverCalls, DEFAULT_PUSH_PREFERENCES.serverCalls),
    geoMessages: parseFilterMode(obj.geoMessages, DEFAULT_PUSH_PREFERENCES.geoMessages),
    agoraRepliesMentions: parseFilterOrBool(
      obj.agoraRepliesMentions,
      DEFAULT_PUSH_PREFERENCES.agoraRepliesMentions
    ),
    agoraReactionsReposts: parseFilterOrBool(
      obj.agoraReactionsReposts,
      DEFAULT_PUSH_PREFERENCES.agoraReactionsReposts
    ),
    agoraZaps: parseFilterOrBool(obj.agoraZaps, DEFAULT_PUSH_PREFERENCES.agoraZaps),
    agoraFollows: parseFilterOrBool(obj.agoraFollows, DEFAULT_PUSH_PREFERENCES.agoraFollows),
    showPreviews: parseFilterOrBool(obj.showPreviews, DEFAULT_PUSH_PREFERENCES.showPreviews),
  }
}

function validateSubscription(raw: unknown): WebPushSubscriptionJSON | null {
  if (!raw || typeof raw !== 'object') return null
  const sub = raw as Partial<WebPushSubscriptionJSON>
  if (typeof sub.endpoint !== 'string' || !/^https:\/\//i.test(sub.endpoint.trim())) {
    return null
  }
  if (
    !sub.keys ||
    typeof sub.keys !== 'object' ||
    typeof sub.keys.p256dh !== 'string' ||
    sub.keys.p256dh.trim().length < 40 ||
    typeof sub.keys.auth !== 'string' ||
    sub.keys.auth.trim().length < 16
  ) {
    return null
  }
  return {
    endpoint: sub.endpoint.trim(),
    expirationTime: typeof sub.expirationTime === 'number' ? sub.expirationTime : null,
    keys: {
      p256dh: sub.keys.p256dh.trim(),
      auth: sub.keys.auth.trim(),
    },
  }
}

async function deleteOwnedAliases(
  kv: KVNamespace,
  masterPubkey: string,
  aliases: string[]
): Promise<void> {
  const owner = masterPubkey.toLowerCase()
  for (const raw of aliases) {
    if (!isHex64(raw)) continue
    const aliasPk = raw.toLowerCase()
    const key = aliasKeyForPubkey(aliasPk)
    const current = await kv.get(key)
    if (current?.toLowerCase() === owner) await kv.delete(key)
  }
}

async function deleteUserRecordAndAliases(
  kv: KVNamespace,
  masterPubkey: string,
  existingRecord?: StoredUserRecord | null
): Promise<void> {
  const pk = masterPubkey.toLowerCase()
  const priorAliases = Array.isArray(existingRecord?.aliasPubkeys)
    ? existingRecord.aliasPubkeys
    : []
  await kv.delete(subKeyForPubkey(pk))
  await deleteOwnedAliases(kv, pk, priorAliases)
}

async function handlePostSubscribe(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text()
  const auth = await verifyNip98Request(request, rawBody)
  if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status)

  let body: {
    pubkey?: unknown
    aliasPubkeys?: unknown
    subscription?: unknown
    relays?: unknown
    geohashes?: unknown
    publicPinnedRoomFallback?: unknown
    serverIds?: unknown
    preferences?: unknown
  }
  try {
    body = JSON.parse(rawBody) as typeof body
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400)
  }

  if (!isHex64(body.pubkey) || body.pubkey.toLowerCase() !== auth.pubkey) {
    return jsonResponse({ ok: false, error: 'Pubkey mismatch with NIP-98 signer.' }, 403)
  }

  const subscription = validateSubscription(body.subscription)
  if (!subscription) {
    return jsonResponse({ ok: false, error: 'Invalid Web Push subscription payload.' }, 400)
  }

  const endpointHash = (await sha256Hex(subscription.endpoint)).slice(0, 24)
  const now = Date.now()
  const device: StoredDeviceSubscription = {
    endpointHash,
    subscription,
    relays: normalizeStringList(body.relays, 12, 160),
    geohashes: normalizeStringList(body.geohashes, 12, 54),

    serverIds: normalizeStringList(body.serverIds, 20, 96),
    preferences: normalizePreferences(body.preferences),
    updatedAt: now,
  }

  const key = subKeyForPubkey(auth.pubkey)
  const existing = (await env.PUSH_KV.get(key, 'json')) as StoredUserRecord | null
  const priorDevices = Array.isArray(existing?.devices) ? existing.devices : []
  const priorDevice = priorDevices.find((d) => d.endpointHash === endpointHash)
  if (body.publicPinnedRoomFallback === true && device.preferences.geoMessages === 'all') {
    device.publicPinnedRoomFallback = true
    const sameRooms = priorDevice?.publicPinnedRoomFallback && JSON.stringify([...priorDevice.geohashes].sort())
      === JSON.stringify([...device.geohashes].sort())
    device.publicPinnedRoomSince = sameRooms ? (priorDevice?.publicPinnedRoomSince ?? now) : now
  }
  const merged = priorDevices.filter(
    (d) => d.endpointHash !== endpointHash && d.subscription?.endpoint !== subscription.endpoint
  )
  merged.push(device)
  // Keep up to MAX_DEVICES_PER_PUBKEY most recently updated devices
  merged.sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))
  const capped = merged.slice(-MAX_DEVICES_PER_PUBKEY)

  const priorAliases = normalizeAliasPubkeys(existing?.aliasPubkeys, auth.pubkey)
  const nextAliases =
    body.aliasPubkeys !== undefined
      ? normalizeAliasPubkeys(body.aliasPubkeys, auth.pubkey)
      : priorAliases

  const nextAliasSet = new Set(nextAliases)
  const priorAliasSet = new Set(priorAliases)
  const staleAliases = priorAliases.filter((a) => !nextAliasSet.has(a))
  const addedAliases = nextAliases.filter((a) => !priorAliasSet.has(a))

  const record: StoredUserRecord = {
    pubkey: auth.pubkey,
    devices: capped,
    aliasPubkeys: nextAliases,
    updatedAt: now,
  }
  await env.PUSH_KV.put(key, JSON.stringify(record))

  for (const aliasPk of addedAliases) {
    await env.PUSH_KV.put(aliasKeyForPubkey(aliasPk), auth.pubkey)
  }
  if (staleAliases.length > 0) await deleteOwnedAliases(env.PUSH_KV, auth.pubkey, staleAliases)

  return jsonResponse({ ok: true, devices: capped.length, aliases: nextAliases.length })
}

async function handleDeleteSubscribe(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text()
  const auth = await verifyNip98Request(request, rawBody)
  if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status)

  let body: { pubkey?: unknown; endpoint?: unknown }
  try {
    body = JSON.parse(rawBody) as typeof body
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400)
  }

  if (!isHex64(body.pubkey) || body.pubkey.toLowerCase() !== auth.pubkey) {
    return jsonResponse({ ok: false, error: 'Pubkey mismatch with NIP-98 signer.' }, 403)
  }

  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
  const key = subKeyForPubkey(auth.pubkey)
  const existing = (await env.PUSH_KV.get(key, 'json')) as StoredUserRecord | null

  if (!existing || !Array.isArray(existing.devices) || existing.devices.length === 0) {
    await deleteUserRecordAndAliases(env.PUSH_KV, auth.pubkey, existing)
    return jsonResponse({ ok: true, devices: 0 })
  }

  const remaining = endpoint
    ? existing.devices.filter((d) => d.subscription?.endpoint !== endpoint)
    : []

  if (remaining.length === 0) {
    await deleteUserRecordAndAliases(env.PUSH_KV, auth.pubkey, existing)
  } else {
    await env.PUSH_KV.put(
      key,
      JSON.stringify({
        pubkey: auth.pubkey,
        devices: remaining,
        aliasPubkeys: normalizeAliasPubkeys(existing.aliasPubkeys, auth.pubkey),
        updatedAt: Date.now(),
      } satisfies StoredUserRecord)
    )
  }

  return jsonResponse({ ok: true, devices: remaining.length })
}

async function handleTestPush(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text()
  const auth = await verifyNip98Request(request, rawBody)
  if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status)

  let body: { pubkey?: unknown; endpoint?: unknown; testId?: unknown }
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400)
    }
    body = parsed
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400)
  }
  if (body.pubkey !== undefined && (!isHex64(body.pubkey) || body.pubkey.toLowerCase() !== auth.pubkey)) {
    return jsonResponse({ ok: false, error: 'Pubkey mismatch with NIP-98 signer.' }, 403)
  }
  if (typeof body.endpoint !== 'string' || body.endpoint.length > 4096 ||
      typeof body.testId !== 'string' || !/^[a-f0-9]{32}$/.test(body.testId)) {
    return jsonResponse({ ok: false, error: 'Update Agnostr and test the active device again.' }, 400)
  }

  const record = (await env.PUSH_KV.get(subKeyForPubkey(auth.pubkey), 'json')) as StoredUserRecord | null
  // Select only a pre-existing subscription belonging to this signer. Never
  // issue a provider request to a URL obtained directly from this request.
  const device = Array.isArray(record?.devices)
    ? record.devices.find((entry) => entry.subscription?.endpoint === body.endpoint)
    : undefined
  if (!device) {
    return jsonResponse({ ok: false, error: 'This device is not registered. Reconnect push and try again.' }, 404)
  }

  const testId = body.testId
  const tag = `agnostr-test-${testId}`
  const payload: ProfileAwarePushPayload = {
    title: 'Agnostr Test Push',
    body: 'This device received an Agnostr test notification.',
    tag,
    forceShow: true,
    data: {
      category: 'test',
      tag,
      testId,
      recipientPubkey: auth.pubkey,
    },
  }
  const result = await sendWebPushNotification({
    subscription: device.subscription,
    payload,
    vapidPublicKey: env.VAPID_PUBLIC_KEY,
    vapidPrivateKey: env.VAPID_PRIVATE_KEY,
    vapidSubject: env.VAPID_SUBJECT,
    ttlSeconds: 45,
    urgency: 'high',
  })
  // Acceptance by APNs/FCM/etc. is not proof of display. The client waits
  // independently for a service worker receipt with this exact test ID.
  return jsonResponse({
    ok: result.ok,
    accepted: result.ok,
    testId,
    delivered: result.ok ? 1 : 0,
    failed: result.ok ? 0 : 1,
    results: [{ status: result.status, ok: result.ok, expired: result.expired }],
    ...(!result.ok ? {
      error: result.expired ? 'This device subscription expired. Reconnect push and test again.' :
        'The push provider did not accept this device’s test notification.',
    } : {}),
  }, result.ok ? 200 : result.expired ? 410 : 502)
}

interface PokeRequestBody {
  recipientPubkeys?: unknown
  category?: unknown
  eventId?: unknown
  noteId?: unknown
  callId?: unknown
  mediaType?: unknown
  serverId?: unknown
  channelId?: unknown
  geohash?: unknown
  senderName?: unknown
  preview?: unknown
  isMention?: unknown
}

const VALID_POKE_CATEGORIES = new Set<PokeCategory>([
  'dm',
  'dm-call',
  'server-message',
  'server-call',
  'geo-message',
  'geo-call',
  'agmail',
  'agmail-cc',
  'call-cancel',
  'agora-reply',
  'agora-mention',
  'agora-like',
  'agora-repost',
  'agora-zap',
  'agora-follow',
])

function isPokeAllowedByPreferences(
  category: PokeCategory,
  rawPrefs: StoredPushPreferences,
  isMention?: boolean
): boolean {
  const prefs = normalizePreferences(rawPrefs)
  switch (category) {
    case 'dm':
      return prefs.dms
    case 'agmail':
      return prefs.agmail
    case 'agmail-cc':
      return prefs.agmailCcBcc
    case 'dm-call':
    case 'call-cancel':
      return prefs.dmCallRinging
    case 'server-message':
      if (isMention === false) return prefs.serverMessages === 'all'
      return (
        prefs.directPings ||
        prefs.serverMessages === 'all' ||
        prefs.serverMessages === 'mentions'
      )
    case 'server-call':
      return prefs.serverCalls
    case 'geo-message':
      if (isMention === false) return prefs.geoMessages === 'all'
      return (
        prefs.directPings ||
        prefs.geoMessages === 'all' ||
        prefs.geoMessages === 'mentions'
      )
    case 'geo-call':
      return prefs.serverCalls || prefs.dmCallRinging || prefs.geoMessages !== 'off'
    case 'agora-reply':
    case 'agora-mention':
      return prefs.agoraRepliesMentions
    case 'agora-like':
    case 'agora-repost':
      return prefs.agoraReactionsReposts
    case 'agora-zap':
      return prefs.agoraZaps
    case 'agora-follow':
      return prefs.agoraFollows
    case 'test':
      return true
  }
}

function buildPokePayload(opts: {
  category: PokeCategory
  recipientPubkey: string
  senderPubkey: string
  senderName?: string
  preview?: string
  noteId?: string
  callId?: string
  mediaType?: 'audio' | 'video'
  serverId?: string
  channelId?: string
  geohash?: string
  showPreviews: boolean
}): ProfileAwarePushPayload {
  const {
    category,
    recipientPubkey,
    senderPubkey,
    noteId,
    callId,
    mediaType,
    serverId,
    channelId,
    geohash,
    showPreviews,
  } = opts
  const safeSender = showPreviews && opts.senderName ? opts.senderName.trim().slice(0, 48) : ''
  const safePreview = showPreviews && opts.preview ? opts.preview.trim().replace(/\s+/g, ' ').slice(0, 120) : ''

  if (category === 'call-cancel') {
    return {
      action: 'call-cancel',
      type: 'call-cancel',
      callId,
      data: {
        category: 'dm-call',
        callId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'dm-call') {
    const kindWord = mediaType === 'video' ? 'video' : 'voice'
    return {
      title: safeSender ? `Incoming ${kindWord} call · ${safeSender}` : `Incoming ${kindWord} call`,
      body: 'Open Agnostr to respond.',
      tag: callId ? `agnostr-call-${callId}` : 'agnostr-call',
      renotify: true,
      requireInteraction: true,
      vibrate: [500, 220, 500, 220, 700],
      callId,
      data: {
        category: 'dm-call',
        callId,
        mediaType: mediaType ?? 'audio',
        peerPubkey: senderPubkey,
        recipientPubkey,
        callerNickname: safeSender || undefined,
      },
    }
  }

  if (category === 'agora-reply') {
    return {
      title: safeSender ? `${safeSender} replied on Agora` : 'New reply on Agora',
      body: safePreview || 'Someone replied to your post on Agora.',
      tag: noteId
        ? `agnostr-agora-reply-${noteId.slice(0, 12)}`
        : `agnostr-agora-reply-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agora-reply',
        noteId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'agora-mention') {
    return {
      title: safeSender ? `${safeSender} mentioned you on Agora` : 'New mention on Agora',
      body: safePreview || 'Someone mentioned you on Agora.',
      tag: noteId
        ? `agnostr-agora-mention-${noteId.slice(0, 12)}`
        : `agnostr-agora-mention-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agora-mention',
        noteId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'agora-like') {
    return {
      title: safeSender ? `${safeSender} liked your post` : 'New like on Agora',
      body: safePreview || 'Someone liked your post on Agora.',
      tag: noteId
        ? `agnostr-agora-like-${noteId.slice(0, 12)}`
        : `agnostr-agora-like-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agora-like',
        noteId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'agora-repost') {
    return {
      title: safeSender ? `${safeSender} reposted your note` : 'New repost on Agora',
      body: safePreview || 'Someone reposted your note on Agora.',
      tag: noteId
        ? `agnostr-agora-repost-${noteId.slice(0, 12)}`
        : `agnostr-agora-repost-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agora-repost',
        noteId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'agora-zap') {
    return {
      title: safeSender ? `${safeSender} zapped you on Agora` : 'New Zap on Agora',
      body: safePreview || 'Someone zapped your post on Agora.',
      tag: noteId
        ? `agnostr-agora-zap-${noteId.slice(0, 12)}`
        : `agnostr-agora-zap-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agora-zap',
        noteId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'agora-follow') {
    return {
      title: safeSender ? `${safeSender} followed you on Agora` : 'New follower on Agora',
      body: 'Tap to view profile on Agora.',
      tag: `agnostr-agora-follow-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agora-follow',
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'server-call') {
    return {
      title: safeSender ? `${safeSender} started a group call` : 'Group Call Active',
      body: 'Open the group to join the call.',
      tag: serverId ? `agnostr-srvcall-${serverId.slice(0, 12)}` : 'agnostr-srvcall',
      callId,
      data: {
        category: 'server-call',
        callId,
        mediaType: mediaType ?? 'audio',
        serverId,
        channelId,
        peerPubkey: senderPubkey,
        recipientPubkey,
        callerNickname: safeSender || undefined,
      },
    }
  }

  if (category === 'geo-call') {
    return {
      title: safeSender
        ? `${safeSender} started a call${geohash ? ` in #${geohash}` : ''}`
        : 'Bitchat Call Active',
      body: 'Open the channel to join the call.',
      tag: geohash ? `agnostr-geocall-${geohash}` : 'agnostr-geocall',
      callId,
      data: {
        category: 'geo-call',
        callId,
        mediaType: mediaType ?? 'audio',
        geohash,
        peerPubkey: senderPubkey,
        recipientPubkey,
        callerNickname: safeSender || undefined,
      },
    }
  }

  if (category === 'agmail') {
    return {
      title: safeSender ? `New Agmail from ${safeSender}` : 'New Agmail',
      body: safePreview || 'You received a new encrypted message in Agmail.',
      tag: `agnostr-mail-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agmail',
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'agmail-cc') {
    return {
      title: safeSender ? `New Agmail (CC/BCC) from ${safeSender}` : 'New Agmail (CC/BCC)',
      body: safePreview || "You were CC'd or BCC'd on a new encrypted Agmail.",
      tag: `agnostr-mail-cc-${senderPubkey.slice(0, 12)}`,
      data: {
        category: 'agmail',
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'server-message') {
    return {
      title: safeSender ? `${safeSender}` : 'New Group Message',
      body: safePreview || 'New message in one of your groups.',
      tag: serverId ? `agnostr-srv-${serverId}-${channelId || ''}` : 'agnostr-srv',
      data: {
        category: 'server-message',
        serverId,
        channelId,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  if (category === 'geo-message') {
    return {
      title: safeSender
        ? geohash
          ? `${safeSender} in #${geohash}`
          : safeSender
        : 'New Bitchat Message',
      body: safePreview || 'New message on Agnostr.',
      tag: geohash ? `agnostr-geo-${geohash}` : 'agnostr-geo',
      data: {
        category: 'geo-message',
        geohash,
        peerPubkey: senderPubkey,
        recipientPubkey,
      },
    }
  }

  // Default: 'dm'
  return {
    title: safeSender ? `${safeSender}` : 'New encrypted message',
    body: safePreview || 'Open Agnostr to read your private message.',
    tag: `agnostr-dm-${senderPubkey.slice(0, 12)}`,
    data: {
      category: 'dm',
      peerPubkey: senderPubkey,
      recipientPubkey,
    },
  }
}

async function handlePoke(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text()
  const auth = await verifyNip98Request(request, rawBody)
  if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status)

  let body: PokeRequestBody
  try {
    body = JSON.parse(rawBody) as PokeRequestBody
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400)
  }

  const category = typeof body.category === 'string' ? (body.category.trim() as PokeCategory) : null
  if (!category || !VALID_POKE_CATEGORIES.has(category)) {
    return jsonResponse({ ok: false, error: 'Invalid poke category.' }, 400)
  }

  if (!Array.isArray(body.recipientPubkeys) || body.recipientPubkeys.length === 0) {
    return jsonResponse({ ok: false, error: 'recipientPubkeys must be a non-empty array.' }, 400)
  }

  const recipients = Array.from(
    new Set(
      body.recipientPubkeys
        .filter((x): x is string => isHex64(x))
        .map((x) => x.toLowerCase())
    )
  )
  if (recipients.length > 20) {
    return jsonResponse({ ok: false, error: 'A push request can target at most 20 distinct recipients.' }, 400)
  }

  const isAgmailCategory = category === 'agmail' || category === 'agmail-cc'
  // Block self-poke spam (allow self-mail in Agmail only)
  const filteredRecipients = recipients.filter(
    (pk) => isAgmailCategory || pk !== auth.pubkey
  )

  if (filteredRecipients.length === 0) {
    return jsonResponse({ ok: true, delivered: 0, skipped: recipients.length, failed: 0 })
  }

  const eventId = typeof body.eventId === 'string' ? body.eventId.trim().slice(0, 96) : ''
  const noteId = isHex64(body.noteId) ? body.noteId.toLowerCase() : undefined
  const callId = typeof body.callId === 'string' ? body.callId.trim().slice(0, 64) : undefined
  const mediaType = body.mediaType === 'video' ? 'video' : body.mediaType === 'audio' ? 'audio' : undefined
  const serverId = typeof body.serverId === 'string' ? body.serverId.trim().slice(0, 256) : undefined
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim().slice(0, 256) : undefined
  const geohash = typeof body.geohash === 'string' ? body.geohash.trim().slice(0, 64) : undefined
  const senderName = typeof body.senderName === 'string' ? body.senderName.trim().slice(0, 48) : undefined
  const preview = typeof body.preview === 'string' ? body.preview.trim().slice(0, 140) : undefined
  const isMention = typeof body.isMention === 'boolean' ? body.isMention : undefined

  if ((category === 'dm-call' || category === 'call-cancel') && !callId) {
    return jsonResponse({ ok: false, error: 'Missing call ID.' }, 400)
  }

  const isCall = category === 'dm-call' || category === 'server-call' || category === 'geo-call' || category === 'call-cancel'
  const ttlSeconds = category === 'dm-call' ? 45 : isCall ? 60 : 86_400
  const expiresAt = Date.now() + ttlSeconds * 1000
  const topic = callId && (category === 'dm-call' || category === 'call-cancel')
    ? `call-${(await sha256Hex(`${auth.pubkey}:${callId}`)).slice(0, 24)}`
    : undefined

  const counts = emptyCounts()
  let skipped = 0
  const submissions: Array<Promise<void>> = []
  const id = await sha256Hex(`poke:${auth.pubkey}:${category}:${eventId || (callId ? 'call:'+callId : crypto.randomUUID())}`)
  const handledMasterPubkeys = new Set<string>()

  for (const recipientPk of filteredRecipients) {
    let resolvedMasterPk = recipientPk
    let key = subKeyForPubkey(resolvedMasterPk)
    let record = (await env.PUSH_KV.get(key, 'json')) as StoredUserRecord | null

    // Resolve derived Bitchat alias pubkeys (`alias:<derivedPk> -> masterPubkey`)
    if (!record || !Array.isArray(record.devices) || record.devices.length === 0) {
      const mappedMaster = await env.PUSH_KV.get(aliasKeyForPubkey(recipientPk))
      if (isHex64(mappedMaster)) {
        resolvedMasterPk = mappedMaster.toLowerCase()
        if (!isAgmailCategory && resolvedMasterPk === auth.pubkey) {
          skipped += 1
          continue
        }
        key = subKeyForPubkey(resolvedMasterPk)
        record = (await env.PUSH_KV.get(key, 'json')) as StoredUserRecord | null
      }
    }

    if (!record || !Array.isArray(record.devices) || record.devices.length === 0) {
      skipped += 1
      continue
    }

    if (handledMasterPubkeys.has(resolvedMasterPk)) {
      skipped += 1
      continue
    }
    handledMasterPubkeys.add(resolvedMasterPk)

    const targets: Target[] = []
    for (const dev of record.devices) {
      if (!isPokeAllowedByPreferences(category, dev.preferences, isMention)) {
        skipped += 1
        continue
      }
      const payload = buildPokePayload({
        category,
        recipientPubkey: resolvedMasterPk,
        senderPubkey: auth.pubkey,
        senderName: category === 'dm' ? undefined : senderName,
        preview: isAgmailCategory || category === 'dm' ? undefined : preview,
        noteId,
        callId,
        mediaType,
        serverId,
        channelId,
        geohash,
        showPreviews: dev.preferences.showPreviews !== false,
      })
      if (payload.data) {
        if (category === 'dm-call') payload.data.expiresAt = expiresAt
        if (category === 'server-message' || category === 'geo-message') payload.data.isMention = isMention === true
        // Private pokes already carry a random message ID. Never link a signed DM poke to a gift wrap.
        if (category === 'dm') {
          if (/^[a-f0-9]{16}$/.test(eventId)) payload.data.pokeId = eventId
        } else if (isAgmailCategory) {
          const mailId = eventId.replace(/:(?:cc|bcc:[0-9]+)$/, '')
          if (/^amail-[a-z0-9]{1,16}-[a-f0-9]{16}$/.test(mailId)) payload.data.pokeId = mailId
        } else if (!isCall && isHex64(eventId)) {
          payload.data.deliveryEventId = eventId.toLowerCase()
        }
      }
      targets.push({ endpointHash: dev.endpointHash, preferences: JSON.stringify(dev.preferences), payload })
    }

    if (targets.length > 0) {
      submissions.push(queueJobs(env, { recipient: resolvedMasterPk, jobs: [{ id, targets, ttlSeconds, topic }] })
        .then((result) => addCounts(counts, result), () => { counts.failed += targets.length }))
      if (submissions.length === 3) {
        await Promise.all(submissions)
        submissions.length = 0
      }
    }
  }
  await Promise.all(submissions)
  const retryableFailures = counts.failed - counts.permanentFailures
  return jsonResponse(
    { ok: retryableFailures === 0, ...counts, skipped, retryableFailures },
    retryableFailures > 0 ? 503 : 200
  )
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }

    const url = new URL(request.url)
    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (request.method === 'GET' && pathname === '/health') {
      return jsonResponse({ ok: true, service: 'agnostr-push', version: 2, currentDeviceTest: true, durableDelivery: Boolean(env.PUSH_DELIVERY) })
    }

    if (request.method === 'GET' && pathname === '/vapid-public-key') {
      return jsonResponse({ publicKey: env.VAPID_PUBLIC_KEY })
    }

    if (request.method === 'POST' && pathname === '/subscribe') {
      return await handlePostSubscribe(request, env)
    }

    if (request.method === 'DELETE' && pathname === '/subscribe') {
      return await handleDeleteSubscribe(request, env)
    }

    if (request.method === 'POST' && pathname === '/test-push') {
      return await handleTestPush(request, env)
    }

    if (request.method === 'POST' && pathname === '/poke') {
      return await handlePoke(request, env)
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404)
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runNostrPushCron(env, controller.scheduledTime).then((summary) => {
      console.info("push relay scan", summary)
    }))
  },
} satisfies ExportedHandler<Env>
