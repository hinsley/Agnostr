import type { Event as NostrEvent } from 'nostr-tools'
import type { SecureGroupStateV2, ServerMessage } from '../types/servers.ts'
import {
  buildRepairRequest, buildRepairResponse, groupRepairScope, isRepairMember, KIND_GROUP_REPAIR,
  openRepairPacket, readRepairResponse, verifyRepairOriginal, type RepairScope,
} from './groupRepair.ts'
import { loadGroupWires } from './groupRepairStore.ts'
import type { RelayPool } from './relayPool.ts'
import { watchRelayRead } from './relayRead.ts'

export interface RepairChannel {
  server: string
  channel: string
  receive: (event: NostrEvent) => Promise<boolean>
}

interface RepairOptions {
  pool: Pick<RelayPool, 'subscribe' | 'retrySubscription' | 'publish'>
  subId: string
  groups: { state: SecureGroupStateV2; relays: string[] }[]
  me: string
  key: Uint8Array
  active: () => RepairChannel | null
  state: (server: string) => SecureGroupStateV2 | undefined
  blocked: (pk: string) => boolean
  rows: (server: string, channel: string) => ServerMessage[]
  report: (message: string) => void
}

interface Round {
  target: RepairChannel
  manual: boolean
  recovered: number
  replied: boolean
  page: number
  request?: string
  more: boolean
  started: number
  peers: Set<string>
  received: Set<string>
}

const now = () => Math.floor(Date.now() / 1000)
const online = () => navigator.onLine !== false && !document.hidden

export function startGroupRepair(opts: RepairOptions) {
  const { me, key, pool } = opts
  const scopes = new Map<string, { scope: RepairScope; server: string; relays: string[] }>()
  const relays = new Set<string>()
  for (const { state, relays: urls } of opts.groups) {
    const scope = groupRepairScope(state)
    if (!scope || !urls.length) continue
    const targets = urls.slice(0, 4)
    scopes.set(scope.tag, { scope, server: state.id, relays: targets })
    for (const url of targets) relays.add(url)
  }
  if (!scopes.size) return null
  let stopped = false
  let round: Round | undefined
  let nextProbe: ReturnType<typeof setTimeout> | undefined
  let finish: ReturnType<typeof setTimeout> | undefined
  let minute = 0
  let inbound = 0
  let answers = 0
  const seen = new Set<string>()
  const scheduled = new Map<string, { timer: ReturnType<typeof setTimeout>; replies: number }>()
  const lastRequest = new Map<string, number>()
  const lastAnswer = new Map<string, number>()
  const active = (r: Round) => !stopped && online() && round === r && opts.active() === r.target
  const current = (state: SecureGroupStateV2) => !stopped && online() && opts.state(state.id) === state &&
    isRepairMember(state, me, now())

  function end(r: Round) {
    if (!active(r)) return
    round = undefined
    if (r.manual) opts.report(r.recovered ? `Recovered ${r.recovered} missing message${r.recovered === 1 ? '' : 's'}.`
      : r.replied ? 'No additional messages found on responding devices.' : 'No other members responded. Try again when someone is online.')
  }

  async function probe(r: Round) {
    const { server, channel } = r.target
    const state = opts.state(server)
    const entry = [...scopes.values()].find(group => group.server === server)
    if (!entry || !state || !current(state) || state.members.length < 2) return end(r)
    const mutations = await loadGroupWires(me, server, channel, 'mutation')
    if (!active(r) || !current(state)) return end(r)
    const request = buildRepairRequest(entry.scope, state, channel, opts.rows(server, channel), mutations, key, now())
    r.request = request.id
    r.peers.clear()
    r.more = false
    r.page++
    void pool.publish(entry.relays, request.event, 3500).catch(() => undefined)
    finish = setTimeout(() => {
      if (active(r) && r.more && r.page < 4) void probe(r).catch(() => end(r))
      else end(r)
    }, 5500)
  }

  function check(manual = false) {
    clearTimeout(nextProbe)
    const target = opts.active()
    if (!target || !online() || stopped) {
      if (manual) opts.report('Connect to check other devices for missing messages.')
      return
    }
    const state = opts.state(target.server)
    if (!state || !current(state) || state.members.length < 2) {
      if (manual) opts.report('Waiting for current group membership.')
      return
    }
    const id = JSON.stringify([target.server, target.channel])
    const last = lastRequest.get(id)
    if (last && now() - last < (manual ? 5 : 90)) {
      if (manual && round?.target === target) {
        round.manual = true
        opts.report('Checking other members’ devices for missing messages…')
      }
      else if (manual) opts.report('A check just finished. Try again in a few seconds.')
      return
    }
    if (lastRequest.size >= 100) lastRequest.delete(lastRequest.keys().next().value!)
    lastRequest.set(id, now())
    clearTimeout(finish)
    round = { target, manual, recovered: 0, replied: false, page: 0, more: false, started: now(), peers: new Set(), received: new Set() }
    if (manual) opts.report('Checking other members’ devices for missing messages…')
    const r = round
    void probe(r).catch(() => end(r))
  }

  function schedule() {
    clearTimeout(nextProbe)
    if (round && round.target !== opts.active()) {
      round = undefined
      clearTimeout(finish)
    }
    if (!stopped && online()) nextProbe = setTimeout(() => check(), 2000)
  }

  async function handle(outer: NostrEvent) {
    if (stopped || !online() || !outer || seen.has(outer.id)) return
    const entry = scopes.get(outer.tags?.[0]?.[1])
    if (!entry) return
    const { server, scope } = entry
    const state = opts.state(server)
    if (!state || !current(state)) return
    const at = now()
    if (at - minute >= 60) {
      minute = at
      inbound = answers = 0
      for (const [pk, time] of lastAnswer) if (time < at - 60) lastAnswer.delete(pk)
    }
    if (++inbound > 100 || groupRepairScope(state)?.tag !== scope.tag) return
    while (seen.size >= 600) seen.delete(seen.values().next().value!)
    seen.add(outer.id)
    const decoded = openRepairPacket(scope, state, outer, me, at)
    if (!decoded || seen.has(decoded.id) || opts.blocked(decoded.sender)) return
    const { id, packet, sender } = decoded
    seen.add(id)
    if (packet.op === 'ask') {
      if (answers >= 12 || scheduled.size >= 8 || at - (lastAnswer.get(sender) ?? 0) < 4) return
      lastAnswer.set(sender, at)
      const { channel } = packet
      const answer = async () => {
        const pending = scheduled.get(id)
        if (!pending || pending.replies >= 2 || !current(state) || opts.blocked(sender)) return
        const [messages, mutations] = await Promise.all([
          loadGroupWires(me, server, channel, 'message'), loadGroupWires(me, server, channel, 'mutation'),
        ])
        if (!current(state) || !isRepairMember(state, sender, now()) || ++answers > 12) return
        const response = await buildRepairResponse(scope, state, packet, id, sender, me,
          opts.rows(server, channel), messages, mutations, opts.blocked, key, now())
        if (!current(state) || opts.blocked(sender) || pending.replies >= (response.count ? 2 : 1)) return
        void pool.publish(entry.relays, response.event, 3500).catch(() => undefined)
      }
      // Wait briefly so other members can answer first in busy groups.
      const timer = setTimeout(() => {
        void answer().catch(() => undefined).finally(() => scheduled.delete(id))
      }, 200 + Math.random() * 2000)
      scheduled.set(id, { timer, replies: 0 })
      const target = opts.active()
      if (target?.server === server && target.channel === channel && !round) schedule()
      return
    }

    const pending = scheduled.get(packet.request)
    if (pending) pending.replies++
    const r = round
    if (!r || !active(r) || r.target.server !== server || r.request !== packet.request ||
        at - r.started > 30 || r.peers.has(sender) || r.peers.size >= 4) return
    r.peers.add(sender)
    const batch = readRepairResponse(packet, sender, key)
    if (!batch) return
    r.replied = true
    for (const event of batch.events) {
      if (!active(r) || !current(state) || r.request !== packet.request || opts.blocked(sender)) return
      if (!event || r.received.has(event.id) || opts.blocked(event.pubkey)) continue
      const original = await verifyRepairOriginal(event, state, r.target.channel, [me, sender], now())
      if (!original || !active(r) || !current(state) || r.received.has(event.id)) continue
      r.received.add(event.id)
      if (await r.target.receive(original.wire)) {
        if (!('op' in original.parsed)) r.recovered++
        if (batch.more) r.more = true
      }
    }
  }

  const watch = watchRelayRead(pool, opts.subId, [...relays].slice(0, 12),
    [{ kinds: [KIND_GROUP_REPAIR], '#t': [...scopes.keys()], limit: 0 }],
    { onEvent: event => { void handle(event).catch(() => undefined) } })
  const resume = () => {
    if (!online()) {
      if (round && !round.replied) lastRequest.delete(JSON.stringify([round.target.server, round.target.channel]))
      round = undefined
      clearTimeout(finish)
      clearTimeout(nextProbe)
    } else schedule()
  }
  window.addEventListener('online', resume)
  window.addEventListener('offline', resume)
  window.addEventListener('pageshow', resume)
  document.addEventListener('visibilitychange', resume)
  schedule()
  return {
    check, schedule,
    stop() {
      stopped = true
      clearTimeout(finish)
      clearTimeout(nextProbe)
      for (const pending of scheduled.values()) clearTimeout(pending.timer)
      scheduled.clear()
      watch.stop()
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', resume)
      window.removeEventListener('pageshow', resume)
      document.removeEventListener('visibilitychange', resume)
    },
  }
}
