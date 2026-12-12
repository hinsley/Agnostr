import type { Filter, Event as NostrEvent } from 'nostr-tools'

const recentLimit = 250
export const groupPageLimit = 120

// Request messages separately so reactions cannot displace them from the result limit.
export function groupChatFilters(tags: readonly string[], chatKind: number, reactionKind: number): Filter[] {
  const filters: Filter[] = []
  for (let i = 0; i < tags.length; i += 32) {
    const chunk = tags.slice(i, i + 32)
    filters.push({ kinds: [chatKind], '#t': chunk, limit: recentLimit })
    filters.push({ kinds: [reactionKind], '#t': chunk, since: Math.floor(Date.now() / 1000) - 86400, limit: 100 })
  }
  return filters
}

export function earlierGroupFilters(filters: Filter[], chatKind: number, until: number): Filter[] {
  return filters.filter(f => f.kinds?.includes(chatKind))
    .map(f => ({ '#t': f['#t'], kinds: [chatKind], until, limit: groupPageLimit }))
}

// Cached messages can predate the entire reply after a long absence. Start paging
// from the relay's oldest result to avoid skipping everything in between.
export function groupHistoryCursor() {
  const windows = new Map<string, { oldest: number; ids: Set<string>; overlap: boolean }>()
  const finished = new Set<string>()
  let before: number | undefined
  return {
    observe(relay: string, event: NostrEvent, cached: boolean) {
      if (finished.has(relay)) return
      const batch = windows.get(relay) ?? { oldest: Infinity, ids: new Set<string>(), overlap: false }
      batch.oldest = Math.min(batch.oldest, event.created_at)
      batch.overlap ||= cached
      if (batch.ids.size < recentLimit) batch.ids.add(event.id)
      windows.set(relay, batch)
    },
    finish(relay: string) {
      const batch = windows.get(relay)
      if (batch && (!batch.overlap || batch.ids.size >= recentLimit)) {
        before = Math.max(before ?? 0, batch.oldest)
      }
      windows.delete(relay)
      finished.add(relay)
    },
    reset(relay: string) {
      windows.delete(relay)
      finished.delete(relay)
    },
    until(oldestLocal: number) {
      return before ?? oldestLocal
    },
    advance(until: number, last: number) {
      before = last === until ? until - 1 : last
    },
  }
}
