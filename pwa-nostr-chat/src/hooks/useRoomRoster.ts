import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AgnostrEngine } from '../types/protocol.ts'
import {
  appendRoomRosterJoins,
  captureRoomRoster,
  roomRosterKey,
  startRoomRosterSampling,
  type RoomRoster,
} from '../lib/roomRoster.ts'

type RoomRosterFrame = { key: string; roster: RoomRoster }

const INITIAL_HYDRATION_WINDOW_MS = 2_000

function rosterEntryCount(roster: RoomRoster): number {
  return roster.type === 'channel' ? roster.peers.length : roster.members.length
}

function hasRosterChanged(prev: RoomRoster, next: RoomRoster): boolean {
  if (prev.type !== next.type) return true
  if (prev.type === 'channel' && next.type === 'channel') {
    if (prev.peers.length !== next.peers.length) return true
    for (let i = 0; i < prev.peers.length; i += 1) {
      const a = prev.peers[i]
      const b = next.peers[i]
      if (
        a.pubkey !== b.pubkey ||
        a.nickname !== b.nickname ||
        a.displayHandle !== b.displayHandle ||
        a.isOnline !== b.isOnline ||
        a.isBlocked !== b.isBlocked ||
        a.isTrusted !== b.isTrusted ||
        a.isAgnostrClient !== b.isAgnostrClient ||
        a.clientName !== b.clientName
      ) {
        return true
      }
    }
    return false
  }
  if (prev.type === 'server' && next.type === 'server') {
    if (prev.members.length !== next.members.length) return true
    for (let i = 0; i < prev.members.length; i += 1) {
      const a = prev.members[i]
      const b = next.members[i]
      if (
        a.member.pubkey !== b.member.pubkey ||
        a.member.nickname !== b.member.nickname ||
        a.member.displayHandle !== b.member.displayHandle ||
        a.isOnline !== b.isOnline ||
        a.isBlocked !== b.isBlocked ||
        a.isTrusted !== b.isTrusted ||
        a.isAgnostrClient !== b.isAgnostrClient ||
        a.clientName !== b.clientName ||
        a.member.isBanned !== b.member.isBanned ||
        a.member.isMuted !== b.member.isMuted ||
        a.member.roleId !== b.member.roleId ||
        a.member.roleRank !== b.member.roleRank ||
        a.member.roleColor !== b.member.roleColor ||
        a.member.roleName !== b.member.roleName ||
        a.member.mutedUntil !== b.member.mutedUntil ||
        a.member.isSelf !== b.member.isSelf ||
        a.member.joinedAt !== b.member.joinedAt ||
        a.member.roles.join(',') !== b.member.roles.join(',') ||
        a.member.isAdmin !== b.member.isAdmin ||
        a.member.isFounder !== b.member.isFounder
      ) {
        return true
      }
    }
    return false
  }
  return true
}

/** Both room-list surfaces read the same sampled presentation state. */
export function useRoomRoster(engine: AgnostrEngine, enabled: boolean): RoomRoster | null {
  const key = enabled ? roomRosterKey(engine) : null
  const latest = useRef(engine)
  const lastPublished = useRef<RoomRosterFrame | null>(null)
  const keyEnteredAtRef = useRef<number>(0)
  const hydratedKeyRef = useRef<string | null>(null)
  const trackedKeyRef = useRef<string | null>(null)
  const [snapshot, setSnapshot] = useState<RoomRosterFrame | null>(null)
  // These committed sources change when the app detects a peer or member.
  const channelPeers = engine.activeView.type === 'channel' ? engine.peers : null
  const groupMembers = engine.activeView.type === 'server' ? engine.servers.members : null

  useLayoutEffect(() => {
    latest.current = engine
  }, [engine])

  useLayoutEffect(() => {
    if (key === null) {
      trackedKeyRef.current = null
      hydratedKeyRef.current = null
      lastPublished.current = null
      return
    }

    // Track fresh navigation into a channel/group for instant initial hydration.
    if (trackedKeyRef.current !== key) {
      trackedKeyRef.current = key
      keyEnteredAtRef.current = Date.now()
      hydratedKeyRef.current = null
    }

    const current = lastPublished.current
    if (current?.key !== key) {
      if (roomRosterKey(latest.current) !== key) return
      const initial = captureRoomRoster(latest.current)
      if (!initial) return
      if (rosterEntryCount(initial) > 1) {
        hydratedKeyRef.current = key
      }
      const next = { key, roster: initial }
      lastPublished.current = next
      setSnapshot(next)
      return
    }

    const inInitialHydrationWindow =
      Date.now() - keyEnteredAtRef.current <= INITIAL_HYDRATION_WINDOW_MS ||
      hydratedKeyRef.current !== key

    if (inInitialHydrationWindow) {
      if (roomRosterKey(latest.current) !== key) return
      const fresh = captureRoomRoster(latest.current)
      if (!fresh) return
      if (rosterEntryCount(fresh) > 1) {
        hydratedKeyRef.current = key
      }
      if (!hasRosterChanged(current.roster, fresh)) return
      const next = { key, roster: fresh }
      lastPublished.current = next
      setSnapshot(next)
      return
    }

    const roster = appendRoomRosterJoins(current.roster, latest.current)
    if (roster === current.roster) return
    const next = { key, roster }
    lastPublished.current = next
    setSnapshot(next)
  }, [key, channelPeers, groupMembers, engine.isExplicitlyTrusted, engine.isPeerBlocked])

  useEffect(() => {
    if (key === null) return
    let isFirstSample = true
    return startRoomRosterSampling(
      () => {
        if (roomRosterKey(latest.current) !== key) return
        const roster = captureRoomRoster(latest.current)
        if (!roster) return
        const prev = lastPublished.current
        if (isFirstSample && prev?.key === key && !hasRosterChanged(prev.roster, roster)) {
          isFirstSample = false
          return
        }
        isFirstSample = false
        if (rosterEntryCount(roster) > 1) {
          hydratedKeyRef.current = key
        }
        const next = { key, roster }
        lastPublished.current = next
        setSnapshot(next)
      },
      { schedule: (callback, delay) => window.setTimeout(callback, delay),
        cancel: (timer) => window.clearTimeout(timer) },
    )
  }, [key])

  // A room/profile switch must not show the previous room's roster.
  return key !== null && snapshot?.key === key ? snapshot.roster : null
}
