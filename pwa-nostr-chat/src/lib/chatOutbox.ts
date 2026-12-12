import type { Event as NostrEvent } from 'nostr-tools'
import type { DeliveryFailureInfo, DmProtocol, GeoMessage, ImageAttachment, VoiceMemoAttachment } from '../types/protocol.ts'
import type { TorrentAttachment } from '../types/torrent.ts'
import type { ServerMessage } from '../types/servers.ts'
import { outboxStorage, type OutboxStore } from './chatOutboxStorage.ts'

type Destination =
  | { kind: 'dm'; peer: string; geohash: string; signer: string; protocol: DmProtocol; replyToId?: string }
  | { kind: 'group'; serverId: string; channelId: string; encrypted: boolean; reply: ServerMessage | null }
  | { kind: 'channel'; geohash: string; signer: string; relays: string[]; teleported: boolean; reply: GeoMessage | null }

export interface OutboxDraft {
  owner: string
  id: string
  destination: Destination
  label: string
  body: string
  scheduledAt?: number
  voiceAttachment?: VoiceMemoAttachment
  imageAttachment?: ImageAttachment
  torrentAttachment?: TorrentAttachment
}

type Wire = {
  event: NostrEvent
  epoch?: number
  gateway?: boolean
  dm?: { protocol: DmProtocol; wireId: string; orderMs: number }
}

export interface OutboxJob extends OutboxDraft {
  revision: number
  createdAt: number
  attempts: number
  retryAt?: number
  error?: string
  paused?: boolean
  wire?: Wire
}

export interface OutboxTicket {
  job: OutboxJob
  current(): boolean
  saveWire(wire: Wire): Promise<void>
}

export class OutboxPaused extends Error {}
type Handler = (ticket: OutboxTicket) => Promise<boolean>

function scope(dest: Destination) {
  if (dest.kind === 'dm') return 'dm:' + dest.peer
  if (dest.kind === 'group') return 'group:' + dest.serverId + ':' + dest.channelId
  return 'channel:' + dest.geohash
}

export const outboxRowId = (job: OutboxJob) =>
  job.destination.kind === 'dm' ? job.id : job.wire?.event.id ?? job.id
const due = (job: OutboxJob) => job.scheduledAt ?? job.createdAt

export class ChatOutbox {
  private readonly store: OutboxStore
  private owner = ''
  private generation = 0
  private isActive = () => false
  private report: (error: string) => void = () => {}
  private readonly handlers = new Map<Destination['kind'], Handler>()
  private readonly jobs = new Map<string, OutboxJob>()
  private readonly published = new Map<string, (id: string) => void>()
  private readonly sending = new Set<string>()
  private readonly retryRequested = new Set<string>()
  private readonly subscribers = new Set<() => void>()
  private snapshot: OutboxJob[] = []
  private writes: Promise<unknown> = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  private channel?: BroadcastChannel
  private lastCreated = 0
  getFailure?: (id: string) => DeliveryFailureInfo | undefined
  onRemoved?: (id: string) => void

  constructor(store = outboxStorage) { this.store = store }

  subscribe = (listener: () => void) => {
    this.subscribers.add(listener)
    return () => { this.subscribers.delete(listener) }
  }
  getSnapshot = () => this.snapshot
  isSending = (job: OutboxJob) => this.sending.has(job.id)
  find = (id: string) => this.jobs.get(id) ?? this.snapshot.find(job => outboxRowId(job) === id)

  register(kind: Destination['kind'], handler: Handler) {
    this.handlers.set(kind, handler)
    this.pump()
    return () => {
      if (this.handlers.get(kind) === handler) this.handlers.delete(kind)
    }
  }

  connect(owner: string, isActive: () => boolean, report: (error: string) => void) {
    if (this.owner) this.reset()
    const generation = ++this.generation
    this.owner = owner
    this.isActive = isActive
    this.report = report
    const resume = () => {
      if (typeof document === 'undefined' || !document.hidden) void this.reload(true)
    }
    const refresh = () => { void this.reload(false) }
    let channel: BroadcastChannel | undefined
    if (typeof window !== 'undefined') {
      window.addEventListener('online', resume)
      window.addEventListener('pageshow', resume)
      document.addEventListener('visibilitychange', resume)
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('agnostr-chat-outbox')
        channel.onmessage = refresh
        this.channel = channel
      }
    }
    void this.reload(true)
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', resume)
        window.removeEventListener('pageshow', resume)
        document.removeEventListener('visibilitychange', resume)
      }
      channel?.close()
      if (channel === this.channel) this.channel = undefined
      if (generation !== this.generation) return
      this.reset()
    }
  }

  private reset() {
    this.generation++
    this.owner = ''
    this.isActive = () => false
    this.jobs.clear()
    this.sending.clear()
    this.retryRequested.clear()
    this.published.clear()
    this.changed()
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work)
    this.writes = result.catch(() => {})
    return result
  }

  private changed(notify = false) {
    this.snapshot = [...this.jobs.values()].sort((a, b) => due(a) - due(b) || a.createdAt - b.createdAt)
    for (const fn of this.subscribers) fn()
    if (notify) this.channel?.postMessage('changed')
    this.pump()
  }

  reconnected() {
    if (this.snapshot.some(job => job.retryAt && !job.paused)) void this.reload(true)
  }

  private reload(wake: boolean) {
    const generation = this.generation
    return this.serial(async () => {
      if (generation !== this.generation || !this.owner || !this.isActive()) return
      const jobs = await this.store.load(this.owner, () => {
        if (generation === this.generation) this.report('One or more saved messages could not be decrypted.')
      })
      if (generation !== this.generation) return
      const remaining = new Set(jobs.map(j => j.id))
      for (const [id, old] of this.jobs) {
        if (!remaining.has(id)) {
          this.jobs.delete(id)
          this.published.delete(id)
          this.onRemoved?.(outboxRowId(old))
        }
      }
      for (const job of jobs) {
        if (job.owner !== this.owner || this.sending.has(job.id)) continue
        if (wake && !job.paused) job.retryAt = undefined
        this.jobs.set(job.id, job)
      }
      this.changed()
    }).catch(() => this.report('Unable to read the encrypted outbox. Check device storage and reopen the app.'))
  }

  async add(draft: OutboxDraft, onPublishedId?: (id: string) => void): Promise<boolean> {
    const generation = this.generation
    const createdAt = Math.max(Date.now(), this.lastCreated + 1)
    this.lastCreated = createdAt
    return this.serial(async () => {
      if (generation !== this.generation || draft.owner !== this.owner || !this.isActive()) return false
      const job: OutboxJob = { ...draft, createdAt, revision: 1, attempts: 0 }
      if (!await this.store.write(job)) throw new Error('Outbox write conflict')
      if (generation !== this.generation) return true
      this.jobs.set(job.id, job)
      if (onPublishedId) this.published.set(job.id, onPublishedId)
      this.changed(true)
      return true
    }).catch(() => {
      this.report('Could not save your message. Free some device storage or allow this site to store data.')
      return false
    })
  }

  private pump() {
    clearTimeout(this.timer)
    if (!this.owner || !this.snapshot.length || !this.isActive()) return
    const now = Date.now()
    let next = Infinity
    const heads = new Set<string>()
    const ready: OutboxJob[] = []
    for (const job of this.snapshot) {
      const key = scope(job.destination)
      // Preserve order during connection outages. A rejected message needs explicit action and
      // must not prevent other messages to the same conversation from reaching recipients.
      if (heads.has(key) || job.paused) continue
      heads.add(key)
      if (this.sending.has(job.id) || !this.handlers.has(job.destination.kind)) continue
      if ((job.attempts || job.destination.kind !== 'channel') && typeof navigator !== 'undefined' && navigator.onLine === false) continue
      const at = Math.max(due(job), job.retryAt ?? 0)
      if (at <= now) ready.push(job)
      else next = Math.min(next, at)
    }
    if (ready.length && this.sending.size < 4) {
      this.timer = setTimeout(() => {
        for (const job of ready.slice(0, 4 - this.sending.size)) void this.run(job)
      }, 0)
    } else if (Number.isFinite(next)) {
      this.timer = setTimeout(() => this.pump(), Math.min(next - now, 2_147_483_647))
    }
  }

  private async run(initial: OutboxJob) {
    const { id, owner, destination } = initial
    const handler = this.handlers.get(destination.kind)
    const generation = this.generation
    const current = () => generation === this.generation && this.jobs.has(id) && this.isActive()
    if (!current() || !handler || this.sending.has(id)) return
    this.sending.add(id)
    this.changed()
    let job = initial
    const commit = async (changes: Partial<OutboxJob>) => this.serial(async () => {
      if (!current()) return false
      const next = { ...job, ...changes, revision: job.revision + 1 }
      if (!await this.store.write(next) || !current()) return false
      job = next
      this.jobs.set(id, job)
      this.changed()
      return true
    })
    const execute = async () => {
      if (!await commit({ attempts: job.attempts + 1, retryAt: undefined })) return false
      const ticket: OutboxTicket = {
        job, current,
        saveWire: async (wire) => {
          if (!await commit({ wire })) throw new OutboxPaused('Message changed in another window.')
        },
      }
      let error: string | undefined
      let paused = false
      let sent = false
      try {
        sent = await handler(ticket)
      } catch (e) {
        error = e instanceof Error ? e.message : undefined
        paused = e instanceof OutboxPaused
      }
      if (!current()) return true
      if (sent) {
        await this.acknowledge(job)
        return true
      }
      const failure = this.getFailure?.(outboxRowId(job))
      paused ||= failure?.stage === 'sign' ||
        (failure?.stage === 'encrypt' && !/missing group encryption key/i.test(failure.summary)) ||
        Boolean(failure?.rejectedRelays.length && failure.rejectedRelays.every(r => /^(invalid|blocked|restricted):/i.test(r.reason)))
      const delay = Math.min(900_000, 10_000 * 2 ** Math.min(job.attempts - 1, 7))
      return commit({
        paused,
        retryAt: Date.now() + Math.round(delay * (1 + Math.random() * 0.2)),
        error: error ?? failure?.summary ?? 'Waiting for a connection.',
      })
    }
    try {
      const finished = typeof navigator !== 'undefined' && navigator.locks
        ? await navigator.locks.request('agnostr-outbox:' + owner + ':' + id, execute)
        : await execute()
      if (!finished && current()) {
        this.sending.delete(id)
        await this.reload(false)
      }
    } catch {
      if (current()) {
        this.jobs.set(id, { ...job, paused: true, error: 'Unable to update device storage. Retry after freeing space.' })
        this.report('Unable to update the outbox. Check device storage.')
      }
    } finally {
      if (generation === this.generation) {
        this.sending.delete(id)
        this.changed()
        if (this.retryRequested.delete(id)) await this.retry(id)
      }
    }
  }

  async retry(id: string): Promise<boolean> {
    const job = this.find(id)
    if (!job || !this.isActive()) return false
    if (this.sending.has(job.id)) {
      // The failure button can render before the encrypted retry time finishes saving.
      if (!this.getFailure?.(outboxRowId(job)) || this.retryRequested.has(job.id)) return false
      this.retryRequested.add(job.id)
      return true
    }
    return this.serial(async () => {
      if (this.jobs.get(job.id) !== job) return false
      const next = { ...job, revision: job.revision + 1, retryAt: undefined, paused: false,
        scheduledAt: job.scheduledAt && job.scheduledAt > Date.now() ? undefined : job.scheduledAt }
      if (!await this.store.write(next)) {
        void this.reload(false)
        return false
      }
      this.jobs.set(job.id, next)
      this.changed(true)
      return true
    }).catch(() => {
      this.report('Unable to retry. Check device storage.')
      return false
    })
  }

  private async acknowledge(job: OutboxJob) {
    // Translation history persists in chat storage. Save it only after relay acceptance.
    const callback = this.published.get(job.id)
    const done = this.remove(job)
    if (callback) {
      try { callback(outboxRowId(job)) } catch { this.report('Could not save outgoing translation history.') }
    }
    await done
  }

  private remove(job: OutboxJob) {
    this.jobs.delete(job.id)
    this.retryRequested.delete(job.id)
    this.published.delete(job.id)
    this.changed()
    return this.serial(async () => {
      await this.store.remove(job.owner, job.id)
      this.channel?.postMessage('changed')
    }).catch(() => {
      this.report('Could not remove this message from device storage. It may retry when you reopen the app.')
      void this.reload(false)
    })
  }

  cancel(id: string) {
    const job = this.find(id)
    if (!job) return false
    void this.remove(job)
    return true
  }

  confirm(id: string) {
    const job = this.find(id)
    if (job?.wire && outboxRowId(job) === id && !this.isSending(job)) void this.acknowledge(job)
  }

  async clear(owner?: string) {
    if (!owner || this.owner === owner) this.reset()
    await this.serial(() => this.store.clear(owner))
    this.channel?.postMessage('changed')
  }
}

export const chatOutbox = new ChatOutbox()
