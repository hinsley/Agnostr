import { formatBitchatChannelHash, makeCelestialChannelKey, parseBitchatChannelHash, parseCelestialChannelKey } from './bitchatChannel.ts'
import { decodePubkeyInput, encodeNpubSafe } from './identity.ts'

export type ParsedAppRoute =
  | { kind: 'dm'; peerPubkey: string }
  | { kind: 'group'; serverId: string; channelId?: string }
  | { kind: 'people' }
  | { kind: 'groups' }
  | { kind: 'globe'; geoKey?: string }
  | { kind: 'mesh' }
  | { kind: 'bitchat'; channelKey: string }
  | { kind: 'agora' }
  | { kind: 'mail' }
  | { kind: 'wallet' }
  | { kind: 'aggregate' }

export type AppRouteTarget = ParsedAppRoute

function stripHashPrefix(rawHash: string): string {
  return (rawHash || '').replace(/^#/, '').trim()
}

function safeDecodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim()
    return decoded || null
  } catch {
    return null
  }
}

export function isAgoraLocationHash(rawHash: string): boolean {
  const lower = stripHashPrefix(rawHash).toLowerCase()
  return (
    lower === 'agora' ||
    lower.startsWith('agora/') ||
    lower.startsWith('agora?') ||
    lower.startsWith('agora=') ||
    lower.startsWith('post=')
  )
}

export function isAggregateLocationHash(rawHash: string): boolean {
  const lower = stripHashPrefix(rawHash).toLowerCase()
  return (
    lower === 'aggregate' ||
    lower.startsWith('aggregate/') ||
    lower.startsWith('aggregate?')
  )
}

/**
 * Returns true for unconsumed one-shot deep-link hashes that dedicated handlers
 * process and scrub (so routine route hash sync never clobbers them first).
 */
export function isTransientDeepLinkHash(rawHash: string): boolean {
  const lower = stripHashPrefix(rawHash).toLowerCase()
  return (
    lower.startsWith('invite=') ||
    lower.startsWith('notify=') ||
    lower.startsWith('dm=') ||
    lower.startsWith('agora=') ||
    lower.startsWith('post=') ||
    lower.startsWith('aggregate?') ||
    lower.startsWith('aggregate/')
  )
}

export function parseAppRouteHash(
  rawHash: string,
  bitchatEnabled: boolean
): ParsedAppRoute | null {
  const trimmed = stripHashPrefix(rawHash)
  if (!trimmed) return null

  const lower = trimmed.toLowerCase()
  if (
    lower.startsWith('invite=') ||
    lower.startsWith('notify=') ||
    lower.startsWith('dm=')
  ) {
    return null
  }

  if (isAgoraLocationHash(rawHash)) return { kind: 'agora' }
  if (isAggregateLocationHash(rawHash)) return { kind: 'aggregate' }

  const normalizedSingle = lower.replace(/\/+$/, '')
  switch (normalizedSingle) {
    case 'people':
      return { kind: 'people' }
    case 'groups':
      return { kind: 'groups' }
    case 'globe':
      return { kind: 'globe' }
    case 'globe/mesh':
      return { kind: 'mesh' }
    case 'mail':
      return { kind: 'mail' }
    case 'wallet':
      return { kind: 'wallet' }
    default:
      break
  }

  if (lower.startsWith('globe/')) {
    const decoded = safeDecodeSegment(trimmed.slice(6).replace(/\/+$/, ''))
    const geo = parseCelestialChannelKey(decoded)
    const geoKey = geo && makeCelestialChannelKey(geo.bodyId, geo.geohash)
    return geoKey ? { kind: 'globe', geoKey } : null
  }

  if (lower.startsWith('dm/')) {
    const rest = trimmed.slice(3).replace(/\/+$/, '')
    if (!rest || rest.includes('/')) return null
    const decoded = safeDecodeSegment(rest)
    if (!decoded) return null
    const peerPubkey = decodePubkeyInput(decoded)
    return peerPubkey ? { kind: 'dm', peerPubkey } : null
  }

  if (lower.startsWith('group/')) {
    const rest = trimmed.slice(6).replace(/\/+$/, '')
    if (!rest) return null
    const parts = rest.split('/')
    if (parts.length > 2) return null
    const serverId = safeDecodeSegment(parts[0])
    if (!serverId) return null
    if (parts.length === 2) {
      const channelId = safeDecodeSegment(parts[1])
      if (!channelId) return null
      return { kind: 'group', serverId, channelId }
    }
    return { kind: 'group', serverId }
  }

  const channelKey = parseBitchatChannelHash(rawHash)
  if (channelKey) {
    if (bitchatEnabled) return { kind: 'bitchat', channelKey }
    // A geographic link is useful without chat. Topics remain chat-only.
    if (parseCelestialChannelKey(channelKey)) return { kind: 'globe', geoKey: channelKey }
  }

  return null
}

export function formatAppRouteHash(route: AppRouteTarget): string {
  switch (route.kind) {
    case 'dm':
      return `#dm/${encodeNpubSafe(route.peerPubkey)}`
    case 'group':
      return route.channelId
        ? `#group/${encodeURIComponent(route.serverId)}/${encodeURIComponent(route.channelId)}`
        : `#group/${encodeURIComponent(route.serverId)}`
    case 'people':
      return '#people'
    case 'groups':
      return '#groups'
    case 'globe':
      return route.geoKey ? `#globe/${route.geoKey}` : '#globe'
    case 'mesh':
      return '#globe/mesh'
    case 'agora':
      return '#agora'
    case 'mail':
      return '#mail'
    case 'wallet':
      return '#wallet'
    case 'aggregate':
      return '#aggregate'
    case 'bitchat':
      return formatBitchatChannelHash(route.channelKey)
  }
}
