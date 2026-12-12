import type { Filter } from 'nostr-tools'
import type { RelayPool, SubscriptionHandlers } from './relayPool.ts'

export type RelayReadStatus = 'loading' | 'ready' | 'waiting'

const retryDelays = [6000, 15000, 35000] as const

/** Keep listening to slow relays after the first response. Retry missing or
 * closed subscriptions independently without tearing down healthy ones. */
export function watchRelayRead(
  pool: Pick<RelayPool, 'subscribe' | 'retrySubscription'>,
  id: string,
  relays: string[],
  filters: Filter[],
  handlers: SubscriptionHandlers,
  onStatus?: (status: RelayReadStatus) => void,
) {
  const pending = new Set(relays)
  const answeredAt = new Map<string, number>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let disposed = false
  let lastRequest = Date.now()
  let hiddenAt: number | undefined
  let received = false
  let status: RelayReadStatus = 'loading'
  const report = (next: RelayReadStatus) => {
    if (status === next) return
    status = next
    onStatus?.(next)
  }

  function schedule() {
    if (disposed || !pending.size || timer !== undefined || document.hidden || attempt >= retryDelays.length) return
    timer = setTimeout(() => {
      timer = undefined
      if (disposed || document.hidden) return
      if (!received && relays.length - pending.size < Math.min(2, relays.length)) report('waiting')
      if (navigator.onLine === false) return
      attempt++
      lastRequest = Date.now()
      pool.retrySubscription(id, pending)
      schedule()
    }, retryDelays[attempt])
  }

  function offline() {
    clearTimeout(timer)
    timer = undefined
    received = false
    report('waiting')
  }

  function refresh() {
    if (disposed) return
    clearTimeout(timer)
    timer = undefined
    lastRequest = Date.now()
    attempt = 0
    received = false
    for (const relay of relays) {
      pending.add(relay)
      handlers.onRelayReset?.(relay)
    }
    if (navigator.onLine === false) return offline()
    report('loading')
    pool.retrySubscription(id, pending)
    schedule()
  }

  function resume() {
    if (document.hidden) {
      hiddenAt = Date.now()
      clearTimeout(timer)
      timer = undefined
      return
    }
    if (hiddenAt !== undefined && Date.now() - hiddenAt > 15000 && Date.now() - lastRequest > 1000) refresh()
    else schedule()
    hiddenAt = undefined
  }

  function restored(event: PageTransitionEvent) {
    if (event.persisted && Date.now() - lastRequest > 1000) refresh()
  }

  const unsubscribe = pool.subscribe(id, relays, filters, {
    onEvent(event, relay) {
      if (disposed) return
      handlers.onEvent(event, relay)
    },
    onEose(relay) {
      if (disposed) return
      if (!pending.delete(relay)) return
      answeredAt.set(relay, Date.now())
      if (!pending.size) {
        clearTimeout(timer)
        timer = undefined
      }
      if (!received && relays.length - pending.size >= Math.min(2, relays.length)) report('ready')
      handlers.onEose?.(relay)
    },
    onRelayReset(relay) {
      if (disposed) return
      pending.add(relay)
      if (pending.size === relays.length) received = false
      attempt = 0
      handlers.onRelayReset?.(relay)
      schedule()
    },
    onClosed(relay) {
      if (disposed) return
      // Some relays immediately close every request after sending stored events.
      // Only start a new retry sequence after a stable connection.
      const since = answeredAt.get(relay)
      if (!pending.has(relay) && since !== undefined && Date.now() - since > 60000) attempt = 0
      pending.add(relay)
      if (pending.size === relays.length) {
        received = false
        report('waiting')
      }
      handlers.onClosed?.(relay)
      schedule()
    },
  })
  if (navigator.onLine === false) offline()
  else schedule()
  window.addEventListener('offline', offline)
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('online', refresh)
  window.addEventListener('pageshow', restored)
  return {
    refresh,
    received() {
      if (disposed || received) return
      received = true
      report('ready')
    },
    stop() {
      if (disposed) return
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', refresh)
      window.removeEventListener('pageshow', restored)
      unsubscribe()
    },
  }
}
