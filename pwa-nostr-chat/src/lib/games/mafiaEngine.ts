import {
  DEFAULT_MAFIA_OPTIONS,
  MAFIA_SKIP_VOTE_TARGET,
  type MafiaHistoryEntry,
  type MafiaInspectionRecord,
  type MafiaPhase,
  type MafiaPrivateRoleState,
  type MafiaPublicPlayer,
  type MafiaPublicState,
  type MafiaRole,
  type MafiaSetupOptions,
  type MafiaWinner,
} from '../../types/games.ts'

export const MAFIA_MIN_PLAYERS = 4
export const MAFIA_MAX_PLAYERS = 12
export const MAFIA_MIN_NIGHT_SECONDS = 15
export const MAFIA_MAX_NIGHT_SECONDS = 120
export const MAFIA_MIN_DAY_SECONDS = 30
export const MAFIA_MAX_DAY_SECONDS = 240
export const MAFIA_MAX_HISTORY = 32

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i
const VALID_MAFIA_PHASES = new Set<MafiaPhase>(['lobby', 'night', 'day', 'finished'])
const VALID_MAFIA_ROLES = new Set<MafiaRole>(['mafia', 'doctor', 'detective', 'villager'])

/** Host-authoritative Mafia state. Secret fields are NEVER broadcast in MafiaPublicState. */
export interface MafiaHostState {
  publicState: MafiaPublicState
  roles: Record<string, MafiaRole>
  mafiaTargets: Record<string, string>
  mafiaTargetOrder: string[]
  doctorTarget: string | null
  detectiveTarget: string | null
  lastDoctorSaveTarget: string | null
  inspectionsByPubkey: Record<string, MafiaInspectionRecord[]>
}

export interface MafiaNightResolutionResult {
  hostState: MafiaHostState
  inspectionResult?: {
    detectivePubkey: string
    record: MafiaInspectionRecord
  }
}

export interface MafiaNightActionResult {
  hostState: MafiaHostState
  resolved: boolean
  mafiaTargetUpdated: boolean
  inspectionResult?: {
    detectivePubkey: string
    record: MafiaInspectionRecord
  }
}

export interface MafiaDayVoteResult {
  hostState: MafiaHostState
  resolved: boolean
}

export interface MafiaTimerTickResult {
  hostState: MafiaHostState
  changed: boolean
  inspectionResult?: {
    detectivePubkey: string
    record: MafiaInspectionRecord
  }
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.max(min, Math.min(max, Math.floor(val)))
}

function normalizePubkey(pk: string): string {
  return pk.trim().toLowerCase()
}

function sanitizeDisplayName(name: string): string {
  const clean = name.trim().slice(0, 40)
  return clean || 'Player'
}

function randomIntBelow(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0
  const maxUint32 = 0x100000000
  const limit = maxUint32 - (maxUint32 % maxExclusive)
  const buf = new Uint32Array(1)
  while (true) {
    crypto.getRandomValues(buf)
    if (buf[0] < limit) return buf[0] % maxExclusive
  }
}

function shuffleInPlace<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = randomIntBelow(i + 1)
    const tmp = items[i]
    items[i] = items[j]
    items[j] = tmp
  }
  return items
}

function formatRoleLabel(role: MafiaRole): string {
  switch (role) {
    case 'mafia':
      return 'Mafia'
    case 'doctor':
      return 'Doctor'
    case 'detective':
      return 'Detective'
    case 'villager':
      return 'Villager'
  }
}

export function normalizeMafiaOptions(raw?: Partial<MafiaSetupOptions>): MafiaSetupOptions {
  const maxPlayers = clampInt(
    raw?.maxPlayers,
    DEFAULT_MAFIA_OPTIONS.maxPlayers,
    MAFIA_MIN_PLAYERS,
    MAFIA_MAX_PLAYERS,
  )
  const mafiaCount: MafiaSetupOptions['mafiaCount'] =
    raw?.mafiaCount === 1 || raw?.mafiaCount === 2 || raw?.mafiaCount === 3
      ? raw.mafiaCount
      : 'auto'
  const enableDoctor =
    typeof raw?.enableDoctor === 'boolean' ? raw.enableDoctor : DEFAULT_MAFIA_OPTIONS.enableDoctor
  const enableDetective =
    typeof raw?.enableDetective === 'boolean'
      ? raw.enableDetective
      : DEFAULT_MAFIA_OPTIONS.enableDetective
  const nightSeconds = clampInt(
    raw?.nightSeconds,
    DEFAULT_MAFIA_OPTIONS.nightSeconds,
    MAFIA_MIN_NIGHT_SECONDS,
    MAFIA_MAX_NIGHT_SECONDS,
  )
  const daySeconds = clampInt(
    raw?.daySeconds,
    DEFAULT_MAFIA_OPTIONS.daySeconds,
    MAFIA_MIN_DAY_SECONDS,
    MAFIA_MAX_DAY_SECONDS,
  )
  const revealRoleOnDeath =
    typeof raw?.revealRoleOnDeath === 'boolean'
      ? raw.revealRoleOnDeath
      : DEFAULT_MAFIA_OPTIONS.revealRoleOnDeath

  return {
    maxPlayers,
    mafiaCount,
    enableDoctor,
    enableDetective,
    nightSeconds,
    daySeconds,
    revealRoleOnDeath,
  }
}

/**
 * Computes balanced Mafia count for a given lobby size:
 * - auto: 1 for 4–6, 2 for 7–9, 3 for 10–12
 * - explicit 1 | 2 | 3: clamped strictly below Math.floor(playerCount / 2)
 */
export function computeMafiaCount(
  playerCount: number,
  pref: MafiaSetupOptions['mafiaCount'],
): number {
  const maxAllowed = Math.max(1, Math.floor(playerCount / 2) - 1)
  if (pref === 'auto') {
    const autoCount = playerCount >= 10 ? 3 : playerCount >= 7 ? 2 : 1
    return Math.min(autoCount, maxAllowed)
  }
  return Math.max(1, Math.min(pref, maxAllowed))
}

function getLivingActiveNightActors(
  players: readonly MafiaPublicPlayer[],
  roles: Record<string, MafiaRole>,
): { mafia: string[]; doctor: string | null; detective: string | null } {
  const mafia: string[] = []
  let doctor: string | null = null
  let detective: string | null = null
  for (const p of players) {
    if (!p.alive) continue
    const role = roles[p.pubkey]
    if (role === 'mafia') mafia.push(p.pubkey)
    else if (role === 'doctor') doctor = p.pubkey
    else if (role === 'detective') detective = p.pubkey
  }
  return { mafia, doctor, detective }
}

function computeNightProgress(
  players: readonly MafiaPublicPlayer[],
  roles: Record<string, MafiaRole>,
  mafiaTargets: Record<string, string>,
  doctorTarget: string | null,
  detectiveTarget: string | null,
  revealRoleOnDeath: boolean,
): { submitted: number; expected: number; allSubmitted: boolean } {
  const active = getLivingActiveNightActors(players, roles)
  const expectedReal = active.mafia.length + (active.doctor ? 1 : 0) + (active.detective ? 1 : 0)
  let submittedReal = 0
  for (const pk of active.mafia) {
    if (mafiaTargets[pk]) submittedReal += 1
  }
  if (active.doctor && doctorTarget) submittedReal += 1
  if (active.detective && detectiveTarget) submittedReal += 1
  const allSubmitted = expectedReal > 0 && submittedReal >= expectedReal
  if (!revealRoleOnDeath) {
    return { submitted: 0, expected: 0, allSubmitted }
  }
  return { submitted: submittedReal, expected: expectedReal, allSubmitted }
}

function evaluateWinner(
  players: readonly MafiaPublicPlayer[],
  roles: Record<string, MafiaRole>,
): MafiaWinner | null {
  let aliveMafia = 0
  let aliveTown = 0
  for (const p of players) {
    if (!p.alive) continue
    if (roles[p.pubkey] === 'mafia') aliveMafia += 1
    else aliveTown += 1
  }
  if (aliveMafia === 0) return 'town'
  if (aliveMafia >= aliveTown) return 'mafia'
  return null
}

function revealAllRoles(
  players: readonly MafiaPublicPlayer[],
  roles: Record<string, MafiaRole>,
): MafiaPublicPlayer[] {
  return players.map((p) => ({
    ...p,
    revealedRole: roles[p.pubkey] ?? p.revealedRole ?? 'villager',
  }))
}

/**
 * Guarantees that living players NEVER carry `revealedRole` in active phases.
 */
export function sanitizeMafiaPublicState(state: MafiaPublicState): MafiaPublicState {
  if (state.phase === 'finished') return state
  return {
    ...state,
    players: state.players.map((p) => {
      if (p.alive || !state.config.revealRoleOnDeath) {
        const clean: MafiaPublicPlayer = {
          pubkey: p.pubkey,
          displayName: p.displayName,
          alive: p.alive,
        }
        if (p.eliminatedOnPhase) clean.eliminatedOnPhase = p.eliminatedOnPhase
        if (p.eliminatedDay !== undefined) clean.eliminatedDay = p.eliminatedDay
        return clean
      }
      return p
    }),
  }
}

export function createMafiaGameState(params: {
  gameId: string
  hostPubkey: string
  hostDisplayName: string
  options?: Partial<MafiaSetupOptions>
  nowMs?: number
}): MafiaHostState {
  const now = params.nowMs ?? Date.now()
  const hostPk = normalizePubkey(params.hostPubkey)
  const hostName = sanitizeDisplayName(params.hostDisplayName)
  const config = normalizeMafiaOptions(params.options)

  const publicState: MafiaPublicState = {
    gameId: params.gameId,
    hostPubkey: hostPk,
    roundId: 0,
    phase: 'lobby',
    dayNumber: 0,
    phaseEndsAtMs: null,
    config,
    players: [
      {
        pubkey: hostPk,
        displayName: hostName,
        alive: true,
      },
    ],
    dayVotes: {},
    nightSubmittedCount: 0,
    nightExpectedCount: 0,
    lastAnnouncement: 'Lobby open. Waiting for players (minimum 4).',
    history: [],
    winner: null,
    updatedAtMs: now,
  }

  return {
    publicState,
    roles: {},
    mafiaTargets: {},
    mafiaTargetOrder: [],
    doctorTarget: null,
    detectiveTarget: null,
    lastDoctorSaveTarget: null,
    inspectionsByPubkey: {},
  }
}

export function canStartMafiaGame(state: MafiaPublicState): boolean {
  return state.phase === 'lobby' && state.players.length >= MAFIA_MIN_PLAYERS
}

export function joinMafiaPlayer(
  hostState: MafiaHostState,
  pubkey: string,
  displayName: string,
  nowMs = Date.now(),
): MafiaHostState | null {
  const pk = normalizePubkey(pubkey)
  if (!HEX_PUBKEY_RE.test(pk)) return null
  const cleanName = sanitizeDisplayName(displayName)
  const existingIdx = hostState.publicState.players.findIndex((p) => p.pubkey === pk)
  if (existingIdx >= 0) {
    const existing = hostState.publicState.players[existingIdx]
    if (existing.displayName === cleanName) return null
    const nextPlayers = hostState.publicState.players.map((p, idx) =>
      idx === existingIdx ? { ...p, displayName: cleanName } : p,
    )
    return {
      ...hostState,
      publicState: {
        ...hostState.publicState,
        players: nextPlayers,
        updatedAtMs: nowMs,
      },
    }
  }
  if (hostState.publicState.phase !== 'lobby') return null
  if (hostState.publicState.players.length >= hostState.publicState.config.maxPlayers) return null

  return {
    ...hostState,
    publicState: {
      ...hostState.publicState,
      players: [
        ...hostState.publicState.players,
        {
          pubkey: pk,
          displayName: cleanName,
          alive: true,
        },
      ],
      updatedAtMs: nowMs,
    },
  }
}

export function startMafiaGameState(
  hostState: MafiaHostState,
  nowMs = Date.now(),
): MafiaHostState | null {
  const pub = hostState.publicState
  if (!canStartMafiaGame(pub)) return null

  const n = pub.players.length
  const mafiaTotal = computeMafiaCount(n, pub.config.mafiaCount)
  const roleDeck: MafiaRole[] = []
  for (let i = 0; i < mafiaTotal; i += 1) roleDeck.push('mafia')
  if (pub.config.enableDoctor && roleDeck.length < n) roleDeck.push('doctor')
  if (pub.config.enableDetective && roleDeck.length < n) roleDeck.push('detective')
  while (roleDeck.length < n) roleDeck.push('villager')
  shuffleInPlace(roleDeck)

  const roles: Record<string, MafiaRole> = {}
  const players: MafiaPublicPlayer[] = pub.players.map((p, idx) => {
    roles[p.pubkey] = roleDeck[idx]
    return {
      pubkey: p.pubkey,
      displayName: p.displayName,
      alive: true,
    }
  })

  const progress = computeNightProgress(
    players,
    roles,
    {},
    null,
    null,
    pub.config.revealRoleOnDeath,
  )

  const publicState: MafiaPublicState = sanitizeMafiaPublicState({
    ...pub,
    roundId: pub.roundId + 1,
    phase: 'night',
    dayNumber: 1,
    phaseEndsAtMs: nowMs + pub.config.nightSeconds * 1000,
    players,
    dayVotes: {},
    nightSubmittedCount: progress.submitted,
    nightExpectedCount: progress.expected,
    lastAnnouncement: 'Night 1 falls. Night roles, choose your targets.',
    history: [],
    winner: null,
    updatedAtMs: nowMs,
  })

  return {
    publicState,
    roles,
    mafiaTargets: {},
    mafiaTargetOrder: [],
    doctorTarget: null,
    detectiveTarget: null,
    lastDoctorSaveTarget: null,
    inspectionsByPubkey: {},
  }
}

export function buildMafiaPrivateRoleForPlayer(
  hostState: MafiaHostState,
  pubkey: string,
): MafiaPrivateRoleState | null {
  const pk = normalizePubkey(pubkey)
  const role = hostState.roles[pk]
  if (!role || hostState.publicState.roundId <= 0) return null

  const fellowMafiaPubkeys =
    role === 'mafia'
      ? Object.entries(hostState.roles)
          .filter(([otherPk, r]) => r === 'mafia' && otherPk !== pk)
          .map(([otherPk]) => otherPk)
      : []

  const inspections =
    role === 'detective' ? [...(hostState.inspectionsByPubkey[pk] ?? [])] : []

  const secret: MafiaPrivateRoleState = {
    roundId: hostState.publicState.roundId,
    role,
    fellowMafiaPubkeys,
    inspections,
  }

  if (role === 'mafia') {
    secret.mafiaTargets = { ...hostState.mafiaTargets }
  }
  if (role === 'doctor') {
    secret.lastProtectedPubkey = hostState.lastDoctorSaveTarget
  }
  return secret
}

export function resolveMafiaNightState(
  hostState: MafiaHostState,
  nowMs = Date.now(),
): MafiaNightResolutionResult {
  const pub = hostState.publicState
  if (pub.phase !== 'night') return { hostState }

  const aliveSet = new Set(pub.players.filter((p) => p.alive).map((p) => p.pubkey))
  const active = getLivingActiveNightActors(pub.players, hostState.roles)

  // Determine Mafia target: plurality across living Mafia; tie broken by latest submission in mafiaTargetOrder
  const targetCounts = new Map<string, number>()
  const latestOrderByTarget = new Map<string, number>()
  for (let idx = 0; idx < hostState.mafiaTargetOrder.length; idx += 1) {
    const actor = hostState.mafiaTargetOrder[idx]
    if (!aliveSet.has(actor) || hostState.roles[actor] !== 'mafia') continue
    const target = hostState.mafiaTargets[actor]
    if (!target || !aliveSet.has(target) || hostState.roles[target] === 'mafia') continue
    targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1)
    latestOrderByTarget.set(target, idx)
  }
  // Also include any target not listed in mafiaTargetOrder (defensive)
  for (const [actor, target] of Object.entries(hostState.mafiaTargets)) {
    if (hostState.mafiaTargetOrder.includes(actor)) continue
    if (!aliveSet.has(actor) || hostState.roles[actor] !== 'mafia') continue
    if (!aliveSet.has(target) || hostState.roles[target] === 'mafia') continue
    targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1)
    if (!latestOrderByTarget.has(target)) latestOrderByTarget.set(target, -1)
  }

  let killTarget: string | null = null
  let bestCount = 0
  let bestOrder = -2
  for (const [target, count] of targetCounts.entries()) {
    const order = latestOrderByTarget.get(target) ?? -1
    if (count > bestCount || (count === bestCount && order > bestOrder)) {
      killTarget = target
      bestCount = count
      bestOrder = order
    }
  }

  const savedTarget =
    active.doctor && hostState.doctorTarget && aliveSet.has(hostState.doctorTarget)
      ? hostState.doctorTarget
      : null
  const nextLastDoctorSave = active.doctor ? savedTarget : null

  // Detective inspection resolves at dawn
  let inspectionResult: MafiaNightResolutionResult['inspectionResult']
  const nextInspections: Record<string, MafiaInspectionRecord[]> = {
    ...hostState.inspectionsByPubkey,
  }
  if (
    active.detective &&
    hostState.detectiveTarget &&
    aliveSet.has(hostState.detectiveTarget) &&
    hostState.detectiveTarget !== active.detective
  ) {
    const record: MafiaInspectionRecord = {
      night: pub.dayNumber,
      targetPubkey: hostState.detectiveTarget,
      isMafia: hostState.roles[hostState.detectiveTarget] === 'mafia',
    }
    const prevList = nextInspections[active.detective] ?? []
    nextInspections[active.detective] = [...prevList, record]
    inspectionResult = {
      detectivePubkey: active.detective,
      record,
    }
  }

  let eliminatedPlayer: MafiaPublicPlayer | null = null
  let nextPlayers = pub.players.map((p) => ({ ...p }))
  if (killTarget && killTarget !== savedTarget) {
    nextPlayers = nextPlayers.map((p) => {
      if (p.pubkey !== killTarget) return p
      const updated: MafiaPublicPlayer = {
        ...p,
        alive: false,
        eliminatedOnPhase: 'night',
        eliminatedDay: pub.dayNumber,
      }
      if (pub.config.revealRoleOnDeath) {
        updated.revealedRole = hostState.roles[p.pubkey]
      }
      eliminatedPlayer = updated
      return updated
    })
  }

  const victim = eliminatedPlayer as MafiaPublicPlayer | null
  let announcement = victim
    ? `Dawn of Day ${pub.dayNumber}: ${victim.displayName} was eliminated during the night${
        pub.config.revealRoleOnDeath && victim.revealedRole
          ? ` (${formatRoleLabel(victim.revealedRole)})`
          : ''
      }.`
    : `Dawn of Day ${pub.dayNumber}: Everyone survived the night!`

  const historyEntry: MafiaHistoryEntry = {
    id: `n-${pub.roundId}-${pub.dayNumber}-${nowMs}`,
    dayNumber: pub.dayNumber,
    phase: 'night',
    text: announcement,
    eliminatedPubkey: victim?.pubkey,
    revealedRole: victim?.revealedRole,
    ts: nowMs,
  }

  const winner = evaluateWinner(nextPlayers, hostState.roles)
  if (winner) {
    nextPlayers = revealAllRoles(nextPlayers, hostState.roles)
    announcement = `${announcement} ${
      winner === 'town' ? 'Town wins!' : 'Mafia takes control and wins!'
    }`
  }

  const nextPublic = sanitizeMafiaPublicState({
    ...pub,
    phase: winner ? 'finished' : 'day',
    phaseEndsAtMs: winner ? null : nowMs + pub.config.daySeconds * 1000,
    players: nextPlayers,
    dayVotes: {},
    nightSubmittedCount: 0,
    nightExpectedCount: 0,
    lastAnnouncement: announcement,
    history: [...pub.history, historyEntry].slice(-MAFIA_MAX_HISTORY),
    winner,
    updatedAtMs: nowMs,
  })

  return {
    hostState: {
      ...hostState,
      publicState: nextPublic,
      mafiaTargets: {},
      mafiaTargetOrder: [],
      doctorTarget: null,
      detectiveTarget: null,
      lastDoctorSaveTarget: nextLastDoctorSave,
      inspectionsByPubkey: nextInspections,
    },
    inspectionResult,
  }
}

export function submitMafiaNightActionState(
  hostState: MafiaHostState,
  actorPubkey: string,
  targetPubkey: string,
  nowMs = Date.now(),
): MafiaNightActionResult | null {
  const pub = hostState.publicState
  if (pub.phase !== 'night') return null

  const actor = normalizePubkey(actorPubkey)
  const target = normalizePubkey(targetPubkey)
  const actorPlayer = pub.players.find((p) => p.pubkey === actor)
  const targetPlayer = pub.players.find((p) => p.pubkey === target)
  if (!actorPlayer || !actorPlayer.alive || !targetPlayer || !targetPlayer.alive) return null

  const actorRole = hostState.roles[actor]
  if (!actorRole || actorRole === 'villager') return null

  const nextMafiaTargets = { ...hostState.mafiaTargets }
  let nextMafiaOrder = [...hostState.mafiaTargetOrder]
  let nextDoctorTarget = hostState.doctorTarget
  let nextDetectiveTarget = hostState.detectiveTarget
  let mafiaTargetUpdated = false

  if (actorRole === 'mafia') {
    if (hostState.roles[target] === 'mafia') return null
    nextMafiaTargets[actor] = target
    nextMafiaOrder = [...nextMafiaOrder.filter((pk) => pk !== actor), actor]
    mafiaTargetUpdated = true
  } else if (actorRole === 'doctor') {
    if (hostState.lastDoctorSaveTarget && target === hostState.lastDoctorSaveTarget) return null
    nextDoctorTarget = target
  } else if (actorRole === 'detective') {
    if (target === actor) return null
    nextDetectiveTarget = target
  }

  const progress = computeNightProgress(
    pub.players,
    hostState.roles,
    nextMafiaTargets,
    nextDoctorTarget,
    nextDetectiveTarget,
    pub.config.revealRoleOnDeath,
  )

  const updatedHost: MafiaHostState = {
    ...hostState,
    publicState: sanitizeMafiaPublicState({
      ...pub,
      nightSubmittedCount: progress.submitted,
      nightExpectedCount: progress.expected,
      updatedAtMs: nowMs,
    }),
    mafiaTargets: nextMafiaTargets,
    mafiaTargetOrder: nextMafiaOrder,
    doctorTarget: nextDoctorTarget,
    detectiveTarget: nextDetectiveTarget,
  }

  if (progress.allSubmitted) {
    const resolved = resolveMafiaNightState(updatedHost, nowMs)
    return {
      hostState: resolved.hostState,
      resolved: true,
      mafiaTargetUpdated,
      inspectionResult: resolved.inspectionResult,
    }
  }

  return {
    hostState: updatedHost,
    resolved: false,
    mafiaTargetUpdated,
  }
}

export function resolveMafiaDayState(
  hostState: MafiaHostState,
  nowMs = Date.now(),
): MafiaHostState {
  const pub = hostState.publicState
  if (pub.phase !== 'day') return hostState

  const aliveSet = new Set(pub.players.filter((p) => p.alive).map((p) => p.pubkey))
  const tally = new Map<string, number>()

  for (const [voter, target] of Object.entries(pub.dayVotes)) {
    if (!aliveSet.has(voter)) continue
    if (target !== MAFIA_SKIP_VOTE_TARGET && !aliveSet.has(target)) continue
    tally.set(target, (tally.get(target) ?? 0) + 1)
  }

  let topTarget: string | null = null
  let topCount = 0
  let isTie = false
  for (const [target, count] of tally.entries()) {
    if (count > topCount) {
      topTarget = target
      topCount = count
      isTie = false
    } else if (count === topCount && count > 0) {
      isTie = true
    }
  }

  let eliminatedPlayer: MafiaPublicPlayer | null = null
  let nextPlayers = pub.players.map((p) => ({ ...p }))
  if (topTarget && topCount > 0 && !isTie && topTarget !== MAFIA_SKIP_VOTE_TARGET) {
    nextPlayers = nextPlayers.map((p) => {
      if (p.pubkey !== topTarget) return p
      const updated: MafiaPublicPlayer = {
        ...p,
        alive: false,
        eliminatedOnPhase: 'day',
        eliminatedDay: pub.dayNumber,
      }
      if (pub.config.revealRoleOnDeath) {
        updated.revealedRole = hostState.roles[p.pubkey]
      }
      eliminatedPlayer = updated
      return updated
    })
  }

  const victim = eliminatedPlayer as MafiaPublicPlayer | null
  let announcement: string
  if (victim) {
    announcement = `Dusk of Day ${pub.dayNumber}: ${victim.displayName} was voted out${
      pub.config.revealRoleOnDeath && victim.revealedRole
        ? ` (${formatRoleLabel(victim.revealedRole)})`
        : ''
    }.`
  } else if (topTarget === MAFIA_SKIP_VOTE_TARGET && !isTie && topCount > 0) {
    announcement = `Dusk of Day ${pub.dayNumber}: The town voted to skip elimination.`
  } else {
    announcement = `Dusk of Day ${pub.dayNumber}: No consensus reached — nobody was eliminated.`
  }

  const historyEntry: MafiaHistoryEntry = {
    id: `d-${pub.roundId}-${pub.dayNumber}-${nowMs}`,
    dayNumber: pub.dayNumber,
    phase: 'day',
    text: announcement,
    eliminatedPubkey: victim?.pubkey,
    revealedRole: victim?.revealedRole,
    ts: nowMs,
  }

  const winner = evaluateWinner(nextPlayers, hostState.roles)
  if (winner) {
    nextPlayers = revealAllRoles(nextPlayers, hostState.roles)
    announcement = `${announcement} ${
      winner === 'town' ? 'Town wins!' : 'Mafia takes control and wins!'
    }`
  }

  const nextDayNumber = winner ? pub.dayNumber : pub.dayNumber + 1
  const nextProgress = winner
    ? { submitted: 0, expected: 0 }
    : computeNightProgress(nextPlayers, hostState.roles, {}, null, null, pub.config.revealRoleOnDeath)

  const nextPublic = sanitizeMafiaPublicState({
    ...pub,
    phase: winner ? 'finished' : 'night',
    dayNumber: nextDayNumber,
    phaseEndsAtMs: winner ? null : nowMs + pub.config.nightSeconds * 1000,
    players: nextPlayers,
    dayVotes: {},
    nightSubmittedCount: nextProgress.submitted,
    nightExpectedCount: nextProgress.expected,
    lastAnnouncement: announcement,
    history: [...pub.history, historyEntry].slice(-MAFIA_MAX_HISTORY),
    winner,
    updatedAtMs: nowMs,
  })

  return {
    ...hostState,
    publicState: nextPublic,
    mafiaTargets: {},
    mafiaTargetOrder: [],
    doctorTarget: null,
    detectiveTarget: null,
  }
}

export function submitMafiaDayVoteState(
  hostState: MafiaHostState,
  voterPubkey: string,
  targetPubkey: string,
  nowMs = Date.now(),
): MafiaDayVoteResult | null {
  const pub = hostState.publicState
  if (pub.phase !== 'day') return null

  const voter = normalizePubkey(voterPubkey)
  const rawTarget = targetPubkey.trim()
  const target = rawTarget === MAFIA_SKIP_VOTE_TARGET ? MAFIA_SKIP_VOTE_TARGET : rawTarget.toLowerCase()

  const alivePlayers = pub.players.filter((p) => p.alive)
  const aliveSet = new Set(alivePlayers.map((p) => p.pubkey))
  if (!aliveSet.has(voter)) return null

  if (target !== MAFIA_SKIP_VOTE_TARGET) {
    if (target === voter || !aliveSet.has(target)) return null
  }

  if (pub.dayVotes[voter] === target) return null

  const nextVotes: Record<string, string> = {
    ...pub.dayVotes,
    [voter]: target,
  }

  const updatedHost: MafiaHostState = {
    ...hostState,
    publicState: sanitizeMafiaPublicState({
      ...pub,
      dayVotes: nextVotes,
      updatedAtMs: nowMs,
    }),
  }

  const majority = Math.floor(alivePlayers.length / 2) + 1
  const counts = new Map<string, number>()
  let totalValidVotes = 0
  for (const [v, t] of Object.entries(nextVotes)) {
    if (!aliveSet.has(v)) continue
    totalValidVotes += 1
    counts.set(t, (counts.get(t) ?? 0) + 1)
  }

  let reachedMajority = false
  for (const c of counts.values()) {
    if (c >= majority) {
      reachedMajority = true
      break
    }
  }

  if (reachedMajority || totalValidVotes >= alivePlayers.length) {
    return {
      hostState: resolveMafiaDayState(updatedHost, nowMs),
      resolved: true,
    }
  }

  return {
    hostState: updatedHost,
    resolved: false,
  }
}

export function advanceMafiaPhaseState(
  hostState: MafiaHostState,
  nowMs = Date.now(),
): MafiaNightResolutionResult | null {
  if (hostState.publicState.phase === 'night') {
    return resolveMafiaNightState(hostState, nowMs)
  }
  if (hostState.publicState.phase === 'day') {
    return { hostState: resolveMafiaDayState(hostState, nowMs) }
  }
  return null
}

export function tickMafiaTimer(
  hostState: MafiaHostState,
  nowMs = Date.now(),
): MafiaTimerTickResult {
  const pub = hostState.publicState
  if ((pub.phase !== 'night' && pub.phase !== 'day') || pub.phaseEndsAtMs === null) {
    return { hostState, changed: false }
  }
  if (nowMs < pub.phaseEndsAtMs) {
    return { hostState, changed: false }
  }
  const advanced = advanceMafiaPhaseState(hostState, nowMs)
  if (!advanced) return { hostState, changed: false }
  return {
    hostState: advanced.hostState,
    changed: true,
    inspectionResult: advanced.inspectionResult,
  }
}

export function leaveMafiaPlayer(
  hostState: MafiaHostState,
  pubkey: string,
  nowMs = Date.now(),
): MafiaNightResolutionResult | null {
  const pk = normalizePubkey(pubkey)
  const pub = hostState.publicState
  const target = pub.players.find((p) => p.pubkey === pk)
  if (!target) return null

  if (pub.phase === 'lobby' || pub.phase === 'finished') {
    if (pk === pub.hostPubkey) return null
    return {
      hostState: {
        ...hostState,
        publicState: {
          ...pub,
          players: pub.players.filter((p) => p.pubkey !== pk),
          updatedAtMs: nowMs,
        },
      },
    }
  }

  if (!target.alive) return null

  let nextPlayers = pub.players.map((p) => {
    if (p.pubkey !== pk) return p
    const updated: MafiaPublicPlayer = {
      ...p,
      alive: false,
      eliminatedOnPhase: pub.phase === 'night' ? 'night' : 'day',
      eliminatedDay: pub.dayNumber,
    }
    if (pub.config.revealRoleOnDeath && hostState.roles[pk]) {
      updated.revealedRole = hostState.roles[pk]
    }
    return updated
  })

  const nextDayVotes: Record<string, string> = {}
  for (const [v, t] of Object.entries(pub.dayVotes)) {
    if (v !== pk && t !== pk) nextDayVotes[v] = t
  }
  const nextMafiaTargets = { ...hostState.mafiaTargets }
  delete nextMafiaTargets[pk]
  for (const [mPk, t] of Object.entries(nextMafiaTargets)) {
    if (t === pk) delete nextMafiaTargets[mPk]
  }
  const nextMafiaOrder = hostState.mafiaTargetOrder.filter((mPk) => mPk !== pk && nextMafiaTargets[mPk])
  const nextDoctorTarget = hostState.doctorTarget === pk ? null : hostState.doctorTarget
  const nextDetectiveTarget = hostState.detectiveTarget === pk ? null : hostState.detectiveTarget

  const roleText =
    pub.config.revealRoleOnDeath && hostState.roles[pk]
      ? ` (${formatRoleLabel(hostState.roles[pk])})`
      : ''
  let announcement = `${target.displayName} left the game${roleText}.`

  const winner = evaluateWinner(nextPlayers, hostState.roles)
  if (winner) {
    nextPlayers = revealAllRoles(nextPlayers, hostState.roles)
    announcement = `${announcement} ${
      winner === 'town' ? 'Town wins!' : 'Mafia takes control and wins!'
    }`
  }

  const historyEntry: MafiaHistoryEntry = {
    id: `l-${pub.roundId}-${pub.dayNumber}-${nowMs}`,
    dayNumber: pub.dayNumber,
    phase: pub.phase === 'night' ? 'night' : 'day',
    text: announcement,
    eliminatedPubkey: pk,
    revealedRole: pub.config.revealRoleOnDeath ? hostState.roles[pk] : undefined,
    ts: nowMs,
  }

  const nextProgress =
    !winner && pub.phase === 'night'
      ? computeNightProgress(
          nextPlayers,
          hostState.roles,
          nextMafiaTargets,
          nextDoctorTarget,
          nextDetectiveTarget,
          pub.config.revealRoleOnDeath,
        )
      : { submitted: 0, expected: 0, allSubmitted: false }

  const updatedHost: MafiaHostState = {
    ...hostState,
    publicState: sanitizeMafiaPublicState({
      ...pub,
      phase: winner ? 'finished' : pub.phase,
      phaseEndsAtMs: winner ? null : pub.phaseEndsAtMs,
      players: nextPlayers,
      dayVotes: nextDayVotes,
      nightSubmittedCount: nextProgress.submitted,
      nightExpectedCount: nextProgress.expected,
      lastAnnouncement: announcement,
      history: [...pub.history, historyEntry].slice(-MAFIA_MAX_HISTORY),
      winner,
      updatedAtMs: nowMs,
    }),
    mafiaTargets: nextMafiaTargets,
    mafiaTargetOrder: nextMafiaOrder,
    doctorTarget: nextDoctorTarget,
    detectiveTarget: nextDetectiveTarget,
  }

  if (!winner && pub.phase === 'night' && nextProgress.allSubmitted) {
    return resolveMafiaNightState(updatedHost, nowMs)
  }

  if (!winner && pub.phase === 'day') {
    const aliveList = nextPlayers.filter((p) => p.alive)
    const majority = Math.floor(aliveList.length / 2) + 1
    const counts = new Map<string, number>()
    let totalVotes = 0
    for (const t of Object.values(nextDayVotes)) {
      totalVotes += 1
      counts.set(t, (counts.get(t) ?? 0) + 1)
    }
    const hitMajority = Array.from(counts.values()).some((c) => c >= majority)
    if (aliveList.length > 0 && (hitMajority || totalVotes >= aliveList.length)) {
      return { hostState: resolveMafiaDayState(updatedHost, nowMs) }
    }
  }

  return { hostState: updatedHost }
}

export function restartMafiaGameState(
  hostState: MafiaHostState,
  nowMs = Date.now(),
): MafiaHostState {
  const pub = hostState.publicState
  const resetPlayers: MafiaPublicPlayer[] = pub.players.map((p) => ({
    pubkey: p.pubkey,
    displayName: p.displayName,
    alive: true,
  }))

  return {
    publicState: {
      ...pub,
      phase: 'lobby',
      dayNumber: 0,
      phaseEndsAtMs: null,
      players: resetPlayers,
      dayVotes: {},
      nightSubmittedCount: 0,
      nightExpectedCount: 0,
      lastAnnouncement: 'Lobby ready for a new game.',
      history: [],
      winner: null,
      updatedAtMs: nowMs,
    },
    roles: {},
    mafiaTargets: {},
    mafiaTargetOrder: [],
    doctorTarget: null,
    detectiveTarget: null,
    lastDoctorSaveTarget: null,
    inspectionsByPubkey: {},
  }
}

export function isValidMafiaPublicState(raw: unknown): raw is MafiaPublicState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  if (typeof obj.gameId !== 'string' || !obj.gameId.trim() || obj.gameId.length > 64) return false
  if (typeof obj.hostPubkey !== 'string' || !HEX_PUBKEY_RE.test(obj.hostPubkey)) return false
  if (typeof obj.roundId !== 'number' || !Number.isSafeInteger(obj.roundId) || obj.roundId < 0) {
    return false
  }
  if (typeof obj.phase !== 'string' || !VALID_MAFIA_PHASES.has(obj.phase as MafiaPhase)) {
    return false
  }
  if (
    typeof obj.dayNumber !== 'number' ||
    !Number.isSafeInteger(obj.dayNumber) ||
    obj.dayNumber < 0
  ) {
    return false
  }
  if (
    obj.phaseEndsAtMs !== null &&
    (typeof obj.phaseEndsAtMs !== 'number' || !Number.isFinite(obj.phaseEndsAtMs))
  ) {
    return false
  }
  if (!obj.config || typeof obj.config !== 'object' || Array.isArray(obj.config)) return false
  if (!Array.isArray(obj.players) || obj.players.length < 1 || obj.players.length > MAFIA_MAX_PLAYERS) {
    return false
  }
  const seen = new Set<string>()
  for (const p of obj.players) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false
    const pl = p as Record<string, unknown>
    if (typeof pl.pubkey !== 'string' || !HEX_PUBKEY_RE.test(pl.pubkey)) return false
    const pk = pl.pubkey.toLowerCase()
    if (seen.has(pk)) return false
    seen.add(pk)
    if (typeof pl.displayName !== 'string' || pl.displayName.length > 48) return false
    if (typeof pl.alive !== 'boolean') return false
    if (
      pl.revealedRole !== undefined &&
      (typeof pl.revealedRole !== 'string' || !VALID_MAFIA_ROLES.has(pl.revealedRole as MafiaRole))
    ) {
      return false
    }
  }
  if (!obj.dayVotes || typeof obj.dayVotes !== 'object' || Array.isArray(obj.dayVotes)) return false
  for (const [k, v] of Object.entries(obj.dayVotes as Record<string, unknown>)) {
    if (!HEX_PUBKEY_RE.test(k)) return false
    if (typeof v !== 'string') return false
    if (v !== MAFIA_SKIP_VOTE_TARGET && !HEX_PUBKEY_RE.test(v)) return false
  }
  if (typeof obj.lastAnnouncement !== 'string' || obj.lastAnnouncement.length > 400) return false
  if (!Array.isArray(obj.history) || obj.history.length > MAFIA_MAX_HISTORY + 8) return false
  if (obj.winner !== null && obj.winner !== 'town' && obj.winner !== 'mafia') return false
  return true
}
