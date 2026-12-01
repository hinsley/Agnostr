import { useEffect, useMemo, useState } from 'react'
import {
  Check,
  Clock,
  Crown,
  Eye,
  EyeOff,
  FastForward,
  HeartPulse,
  LogOut,
  Moon,
  Play,
  RotateCcw,
  Search,
  Shield,
  SkipForward,
  Skull,
  Sun,
  Trophy,
  UserPlus,
  Users,
} from 'lucide-react'
import {
  MAFIA_SKIP_VOTE_TARGET,
  type ActiveMafiaSession,
  type MafiaPublicState,
  type MafiaRole,
} from '../../types/games.ts'
import type { SoundCue } from '../../utils/sound.ts'
import { AvatarImg } from '../AvatarImg.tsx'

export interface MafiaTableViewProps {
  session: ActiveMafiaSession
  publicState: MafiaPublicState
  compact?: boolean
  isSeated: boolean
  onJoin: () => void
  onLeave: () => void
  onStart: () => void
  onNightAction: (targetPubkey: string) => void
  onDayVote: (targetPubkey: string) => void
  onAdvancePhase: () => void
  onRestart: () => void
  resolveAvatar: (pubkey: string) => string | undefined
  onPlaySound?: (cue: SoundCue) => void
}

const MAFIA_MIN_PLAYERS = 4

function formatCountdown(remainingSec: number): string {
  const safe = Math.max(0, Math.ceil(remainingSec))
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`
}

function getRoleMeta(role: MafiaRole): { label: string; tone: string } {
  switch (role) {
    case 'mafia':
      return { label: 'Mafia', tone: 'mafia' }
    case 'doctor':
      return { label: 'Doctor', tone: 'doctor' }
    case 'detective':
      return { label: 'Detective', tone: 'detective' }
    default:
      return { label: 'Villager', tone: 'villager' }
  }
}

function renderRoleIcon(role: MafiaRole, size = 13) {
  switch (role) {
    case 'mafia':
      return <Skull size={size} aria-hidden="true" />
    case 'doctor':
      return <HeartPulse size={size} aria-hidden="true" />
    case 'detective':
      return <Search size={size} aria-hidden="true" />
    default:
      return <Shield size={size} aria-hidden="true" />
  }
}

export function MafiaTableView({
  session,
  publicState,
  compact = false,
  isSeated,
  onJoin,
  onLeave,
  onStart,
  onNightAction,
  onDayVote,
  onAdvancePhase,
  onRestart,
  resolveAvatar,
  onPlaySound,
}: MafiaTableViewProps) {
  const [roleHidden, setRoleHidden] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const hasActiveTimer =
    publicState.phaseEndsAtMs !== null &&
    (publicState.phase === 'night' || publicState.phase === 'day')

  useEffect(() => {
    if (!hasActiveTimer) return
    const id = window.setInterval(() => setNowMs(Date.now()), 500)
    return () => window.clearInterval(id)
  }, [hasActiveTimer])

  const myPk = session.localPubkey.trim().toLowerCase()
  const hostPk = publicState.hostPubkey.trim().toLowerCase()
  const mePlayer = useMemo(
    () => publicState.players.find((p) => p.pubkey.toLowerCase() === myPk) ?? null,
    [publicState.players, myPk],
  )
  const amAlive = Boolean(mePlayer?.alive)

  const mySecret =
    session.mySecret && session.mySecret.roundId === publicState.roundId ? session.mySecret : null
  const myRole: MafiaRole | null = mySecret?.role ?? mePlayer?.revealedRole ?? null

  const playerNameByPk = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of publicState.players) {
      map.set(p.pubkey.toLowerCase(), p.displayName)
    }
    return map
  }, [publicState.players])

  const fellowMafiaSet = useMemo(() => {
    const set = new Set<string>()
    if (mySecret?.role === 'mafia') {
      for (const pk of mySecret.fellowMafiaPubkeys) {
        const clean = pk.trim().toLowerCase()
        if (clean && clean !== myPk) set.add(clean)
      }
    }
    return set
  }, [mySecret, myPk])

  const mafiaTeammateTargets = useMemo(() => {
    const byTarget = new Map<string, string[]>()
    if (publicState.phase !== 'night' || mySecret?.role !== 'mafia' || !mySecret.mafiaTargets) {
      return byTarget
    }
    for (const [allyPkRaw, targetPkRaw] of Object.entries(mySecret.mafiaTargets)) {
      const allyPk = allyPkRaw.trim().toLowerCase()
      const targetPk = targetPkRaw.trim().toLowerCase()
      if (!targetPk || allyPk === myPk) continue
      const list = byTarget.get(targetPk) ?? []
      list.push(playerNameByPk.get(allyPk) ?? 'Ally')
      byTarget.set(targetPk, list)
    }
    return byTarget
  }, [publicState.phase, mySecret, myPk, playerNameByPk])

  const inspectionByTarget = useMemo(() => {
    const map = new Map<string, { night: number; isMafia: boolean }>()
    if (mySecret?.role === 'detective') {
      for (const rec of mySecret.inspections) {
        map.set(rec.targetPubkey.trim().toLowerCase(), {
          night: rec.night,
          isMafia: rec.isMafia,
        })
      }
    }
    return map
  }, [mySecret])

  const aliveCount = useMemo(
    () => publicState.players.reduce((sum, p) => sum + (p.alive ? 1 : 0), 0),
    [publicState.players],
  )
  const majorityNeeded = Math.max(1, Math.floor(aliveCount / 2) + 1)

  const dayVoteTally = useMemo(() => {
    const votersByTarget = new Map<string, string[]>()
    const skipVoters: string[] = []
    for (const [voterRaw, targetRaw] of Object.entries(publicState.dayVotes)) {
      const voterPk = voterRaw.trim().toLowerCase()
      const voterName = playerNameByPk.get(voterPk) ?? 'Player'
      if (targetRaw === MAFIA_SKIP_VOTE_TARGET) {
        skipVoters.push(voterName)
      } else {
        const targetPk = targetRaw.trim().toLowerCase()
        const arr = votersByTarget.get(targetPk) ?? []
        arr.push(voterName)
        votersByTarget.set(targetPk, arr)
      }
    }
    return { votersByTarget, skipVoters }
  }, [publicState.dayVotes, playerNameByPk])

  const myCurrentDayVoteRaw = publicState.dayVotes[myPk] ?? null
  const myCurrentDayVote =
    myCurrentDayVoteRaw === MAFIA_SKIP_VOTE_TARGET
      ? MAFIA_SKIP_VOTE_TARGET
      : myCurrentDayVoteRaw?.trim().toLowerCase() ?? null

  const myCurrentNightTarget =
    publicState.phase === 'night' && session.myNightTarget
      ? session.myNightTarget.trim().toLowerCase()
      : null

  const lastProtectedPk = mySecret?.lastProtectedPubkey?.trim().toLowerCase() ?? null

  const canActAtNight =
    publicState.phase === 'night' &&
    isSeated &&
    amAlive &&
    (myRole === 'mafia' || myRole === 'doctor' || myRole === 'detective')

  const canVoteToday = publicState.phase === 'day' && isSeated && amAlive

  const remainingSec =
    hasActiveTimer && publicState.phaseEndsAtMs !== null
      ? Math.max(0, (publicState.phaseEndsAtMs - nowMs) / 1000)
      : null
  const isTimerUrgent = remainingSec !== null && remainingSec <= 10

  const phaseBadge = useMemo(() => {
    if (publicState.phase === 'lobby') {
      return {
        label: `Lobby · ${publicState.players.length}/${publicState.config.maxPlayers}`,
        tone: 'lobby',
        icon: <Users size={13} aria-hidden="true" />,
      }
    }
    if (publicState.phase === 'night') {
      return {
        label: `Night ${publicState.dayNumber}`,
        tone: 'night',
        icon: <Moon size={13} aria-hidden="true" />,
      }
    }
    if (publicState.phase === 'day') {
      return {
        label: `Day ${publicState.dayNumber}`,
        tone: 'day',
        icon: <Sun size={13} aria-hidden="true" />,
      }
    }
    return {
      label: publicState.winner === 'mafia' ? 'Mafia Wins' : 'Town Wins',
      tone: publicState.winner === 'mafia' ? 'finished-mafia' : 'finished-town',
      icon: <Trophy size={13} aria-hidden="true" />,
    }
  }, [publicState.phase, publicState.players.length, publicState.config.maxPlayers, publicState.dayNumber, publicState.winner])

  const helperHint = useMemo(() => {
    if (publicState.phase === 'lobby') {
      return 'Discuss in group chat or voice call · Need 4+ players to start'
    }
    if (publicState.phase === 'day') {
      if (canVoteToday) {
        return 'Discuss in group chat or voice call · Tap a player to vote'
      }
      return 'Discuss in group chat or voice call · Living players vote to eliminate or skip'
    }
    if (publicState.phase === 'night') {
      if (canActAtNight) {
        if (myRole === 'mafia') return 'Night falls · Tap a living town player to target'
        if (myRole === 'doctor') return 'Night falls · Tap a living player to protect tonight'
        if (myRole === 'detective') return 'Night falls · Tap a living player to investigate'
      }
      return 'Night falls · Discuss in group chat or voice call when Dawn arrives'
    }
    return 'Game over · All secret roles revealed'
  }, [publicState.phase, canVoteToday, canActAtNight, myRole])

  const fellowMafiaNames = useMemo(() => {
    const names: string[] = []
    for (const pk of fellowMafiaSet) {
      names.push(playerNameByPk.get(pk) ?? 'Ally')
    }
    return names
  }, [fellowMafiaSet, playerNameByPk])

  const canStart =
    session.isHost &&
    publicState.phase === 'lobby' &&
    publicState.players.length >= MAFIA_MIN_PLAYERS
  const isFull = publicState.players.length >= publicState.config.maxPlayers

  const nightActionVerb =
    myRole === 'mafia' ? 'Target' : myRole === 'doctor' ? 'Protect' : 'Inspect'

  const inspections = mySecret?.role === 'detective' ? mySecret.inspections : []

  return (
    <div
      className={`ag-mafia-view is-phase-${publicState.phase}${compact ? ' is-compact' : ''}`}
      data-phase={publicState.phase}
    >
      {/* Top HUD */}
      <div className="ag-mafia-hud">
        <div className="ag-mafia-hud-left">
          <span className={`ag-mafia-phase-pill is-${phaseBadge.tone}`}>
            {phaseBadge.icon}
            <span>{phaseBadge.label}</span>
          </span>

          {remainingSec !== null && (
            <span
              className={`ag-mafia-timer mono tabular${isTimerUrgent ? ' is-urgent' : ''}`}
              aria-label={`Time remaining: ${formatCountdown(remainingSec)}`}
            >
              <Clock size={12} aria-hidden="true" />
              <span>{formatCountdown(remainingSec)}</span>
            </span>
          )}

          {publicState.phase === 'day' && (
            <span className="ag-mafia-majority-chip mono tabular">
              {majorityNeeded} to eliminate
            </span>
          )}
        </div>

        <div className="ag-mafia-hud-right">
          {myRole && publicState.phase !== 'lobby' && (
            <button
              type="button"
              className={`ag-mafia-role-chip${
                roleHidden ? ' is-concealed' : ` is-role-${getRoleMeta(myRole).tone}`
              }`}
              onClick={() => {
                onPlaySound?.('click')
                setRoleHidden((prev) => !prev)
                setNotesOpen(false)
              }}
              title={roleHidden ? 'Tap to peek at your secret role' : 'Tap to conceal your role'}
              aria-pressed={roleHidden}
            >
              {roleHidden ? (
                <>
                  <Eye size={13} aria-hidden="true" />
                  <span>Role hidden</span>
                </>
              ) : (
                <>
                  {renderRoleIcon(myRole, 13)}
                  <span>{getRoleMeta(myRole).label}</span>
                  <EyeOff size={12} className="ag-mafia-role-eye" aria-hidden="true" />
                </>
              )}
            </button>
          )}

          {!roleHidden && mySecret?.role === 'detective' && inspections.length > 0 && (
            <button
              type="button"
              className={`ag-mafia-notes-btn${notesOpen ? ' is-open' : ''}`}
              onClick={() => {
                onPlaySound?.('click')
                setNotesOpen((prev) => !prev)
              }}
              aria-expanded={notesOpen}
            >
              <Search size={12} aria-hidden="true" />
              <span>Log ({inspections.length})</span>
            </button>
          )}
        </div>
      </div>

      {/* Private Role Detail Strip (Mafia allies or Detective inspection drawer) */}
      {!roleHidden && mySecret?.role === 'mafia' && fellowMafiaNames.length > 0 && publicState.phase !== 'finished' && (
        <div className="ag-mafia-secret-strip is-mafia">
          <Skull size={12} aria-hidden="true" />
          <span className="truncate">
            Mafia {fellowMafiaNames.length === 1 ? 'ally' : 'allies'}:{' '}
            <strong>{fellowMafiaNames.join(', ')}</strong>
          </span>
        </div>
      )}

      {!roleHidden && notesOpen && mySecret?.role === 'detective' && inspections.length > 0 && (
        <div className="ag-mafia-notes-drawer" role="region" aria-label="Detective investigation log">
          <div className="ag-mafia-notes-head">
            <span>Investigation Log</span>
            <button
              type="button"
              className="ag-mafia-notes-close"
              onClick={() => setNotesOpen(false)}
            >
              Hide
            </button>
          </div>
          <div className="ag-mafia-notes-list">
            {inspections.map((rec) => {
              const targetName =
                playerNameByPk.get(rec.targetPubkey.trim().toLowerCase()) ?? 'Player'
              return (
                <div key={`${rec.night}-${rec.targetPubkey}`} className="ag-mafia-note-row">
                  <span className="ag-mafia-note-night mono">N{rec.night}</span>
                  <span className="ag-mafia-note-name truncate">{targetName}</span>
                  <span
                    className={`ag-mafia-inspect-pill ${rec.isMafia ? 'is-mafia' : 'is-town'}`}
                  >
                    {rec.isMafia ? 'Mafia' : 'Town'}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Announcement & Subtle Guidance Strip (No In-Game Chat) */}
      <div className="ag-mafia-announcement">
        {publicState.lastAnnouncement && (
          <p className="ag-mafia-announcement-main">{publicState.lastAnnouncement}</p>
        )}
        <p className="ag-mafia-announcement-hint">{helperHint}</p>
      </div>

      {/* Scrollable Player Card Grid */}
      <div className="ag-mafia-scroll">
        <div className="ag-mafia-grid" role="list" aria-label="Mafia players">
          {publicState.players.map((player) => {
            const pk = player.pubkey.trim().toLowerCase()
            const isMe = pk === myPk
            const isHostCard = pk === hostPk
            const isMafiaAlly = !roleHidden && fellowMafiaSet.has(pk)
            const inspection = !roleHidden ? inspectionByTarget.get(pk) : undefined
            const allyTargetsHere = !roleHidden ? (mafiaTeammateTargets.get(pk) ?? []) : []

            const voters = publicState.phase === 'day' ? (dayVoteTally.votersByTarget.get(pk) ?? []) : []
            const voteCount = voters.length
            const votePct = Math.min(100, Math.round((voteCount / majorityNeeded) * 100))

            const isSelectedDayVote = canVoteToday && myCurrentDayVote === pk
            const isSelectedNightTarget = canActAtNight && myCurrentNightTarget === pk

            let cardClickable = false
            let disabledReason: string | null = null

            if (canVoteToday) {
              if (player.alive && !isMe) {
                cardClickable = true
              }
            } else if (canActAtNight && player.alive) {
              if (myRole === 'mafia') {
                if (!isMe && !fellowMafiaSet.has(pk)) {
                  cardClickable = true
                }
              } else if (myRole === 'doctor') {
                if (lastProtectedPk && pk === lastProtectedPk) {
                  disabledReason = 'Protected last night'
                } else {
                  cardClickable = true
                }
              } else if (myRole === 'detective') {
                if (!isMe) {
                  cardClickable = true
                }
              }
            }

            const handleCardClick = () => {
              if (!cardClickable) return
              onPlaySound?.('click')
              if (canVoteToday) {
                if (isSelectedDayVote) {
                  onDayVote(MAFIA_SKIP_VOTE_TARGET)
                } else {
                  onDayVote(player.pubkey)
                }
              } else if (canActAtNight) {
                onNightAction(player.pubkey)
              }
            }

            const revealedRole = player.revealedRole
            const cardClasses = [
              'ag-mafia-card',
              !player.alive ? 'is-eliminated' : '',
              cardClickable ? 'is-clickable' : '',
              isSelectedDayVote ? 'is-selected is-day-selected' : '',
              isSelectedNightTarget ? 'is-selected is-night-selected' : '',
              isMe ? 'is-me' : '',
              isMafiaAlly ? 'is-ally' : '',
            ]
              .filter(Boolean)
              .join(' ')

            return (
              <button
                key={player.pubkey}
                type="button"
                role="listitem"
                className={cardClasses}
                disabled={!cardClickable}
                aria-pressed={isSelectedDayVote || isSelectedNightTarget}
                onClick={handleCardClick}
              >
                <div className="ag-mafia-card-top">
                  <div className="ag-mafia-avatar-wrap">
                    <AvatarImg
                      pubkey={player.pubkey}
                      pictureUrl={resolveAvatar(player.pubkey)}
                      alt=""
                      width={compact ? 28 : 34}
                      height={compact ? 28 : 34}
                      className="ag-mafia-avatar"
                    />
                    {!player.alive && (
                      <span className="ag-mafia-dead-mark" aria-label="Eliminated">
                        <Skull size={11} aria-hidden="true" />
                      </span>
                    )}
                  </div>

                  <div className="ag-mafia-card-ident">
                    <span className="ag-mafia-card-name truncate">
                      {player.displayName}
                      {isMe && <span className="ag-mafia-you-tag"> (You)</span>}
                    </span>

                    <div className="ag-mafia-card-tags">
                      {isHostCard && (
                        <span className="ag-mafia-micro-badge is-host">
                          <Crown size={10} aria-hidden="true" />
                          <span>Host</span>
                        </span>
                      )}
                      {isMafiaAlly && !revealedRole && (
                        <span className="ag-mafia-micro-badge is-mafia">Ally</span>
                      )}
                      {inspection && !revealedRole && (
                        <span
                          className={`ag-mafia-micro-badge ${
                            inspection.isMafia ? 'is-mafia' : 'is-town'
                          }`}
                        >
                          {inspection.isMafia ? 'Mafia' : 'Town'}
                        </span>
                      )}
                      {revealedRole && (
                        <span
                          className={`ag-mafia-micro-badge is-role-${getRoleMeta(revealedRole).tone}`}
                        >
                          {getRoleMeta(revealedRole).label}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Status / Vote / Night Target Footer inside Card */}
                {!player.alive ? (
                  <div className="ag-mafia-card-meta">
                    Eliminated
                    {player.eliminatedOnPhase && player.eliminatedDay
                      ? ` · ${player.eliminatedOnPhase === 'night' ? 'Night' : 'Day'} ${player.eliminatedDay}`
                      : ''}
                  </div>
                ) : publicState.phase === 'day' ? (
                  <div className="ag-mafia-card-votes">
                    <div className="ag-mafia-vote-row">
                      <span className="ag-mafia-vote-count mono tabular">
                        {voteCount > 0 ? `${voteCount}/${majorityNeeded} votes` : isSelectedDayVote ? 'Your vote' : 'Tap to vote'}
                      </span>
                      {isSelectedDayVote && (
                        <span className="ag-mafia-picked-pill">
                          <Check size={10} aria-hidden="true" />
                          <span>Voted</span>
                        </span>
                      )}
                    </div>
                    {voteCount > 0 && (
                      <>
                        <div className="ag-mafia-vote-bar" aria-hidden="true">
                          <div
                            className="ag-mafia-vote-bar-fill"
                            style={{ width: `${votePct}%` }}
                          />
                        </div>
                        <span className="ag-mafia-voters-list truncate">
                          {voters.join(', ')}
                        </span>
                      </>
                    )}
                  </div>
                ) : publicState.phase === 'night' ? (
                  <div className="ag-mafia-card-meta">
                    {isSelectedNightTarget ? (
                      <span className="ag-mafia-picked-pill is-night">
                        <Check size={10} aria-hidden="true" />
                        <span>{nightActionVerb} locked</span>
                      </span>
                    ) : allyTargetsHere.length > 0 ? (
                      <span className="ag-mafia-ally-target truncate">
                        Ally target: {allyTargetsHere.join(', ')}
                      </span>
                    ) : disabledReason ? (
                      <span className="ag-mafia-disabled-note">{disabledReason}</span>
                    ) : cardClickable ? (
                      <span className="ag-mafia-action-prompt">Tap to {nightActionVerb.toLowerCase()}</span>
                    ) : (
                      <span>Alive</span>
                    )}
                  </div>
                ) : (
                  <div className="ag-mafia-card-meta">
                    {publicState.phase === 'lobby' ? 'Ready' : 'Survived'}
                  </div>
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* Docked Footer Controls */}
      <div className="ag-mafia-footer">
        {publicState.phase === 'lobby' ? (
          <>
            <div className="ag-mafia-footer-meta">
              <span className="mono tabular">
                {publicState.players.length}/{MAFIA_MIN_PLAYERS} min
              </span>
              <span>
                · {publicState.config.enableDoctor ? 'Doctor' : 'No Doctor'} ·{' '}
                {publicState.config.enableDetective ? 'Detective' : 'No Detective'}
              </span>
            </div>
            <div className="ag-mafia-footer-actions">
              {!isSeated ? (
                <button
                  type="button"
                  className="ag-mafia-btn is-primary"
                  disabled={isFull}
                  onClick={() => {
                    onPlaySound?.('click')
                    onJoin()
                  }}
                >
                  <UserPlus size={14} aria-hidden="true" />
                  <span>{isFull ? 'Lobby Full' : 'Join Game'}</span>
                </button>
              ) : (
                <>
                  {session.isHost && (
                    <button
                      type="button"
                      className="ag-mafia-btn is-primary"
                      disabled={!canStart}
                      onClick={() => {
                        onPlaySound?.('click')
                        onStart()
                      }}
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>
                        {canStart
                          ? 'Start Game'
                          : `Need ${MAFIA_MIN_PLAYERS - publicState.players.length} more`}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="ag-mafia-btn is-ghost"
                    onClick={() => {
                      onPlaySound?.('click')
                      onLeave()
                    }}
                  >
                    <LogOut size={13} aria-hidden="true" />
                    <span>Leave</span>
                  </button>
                </>
              )}
            </div>
          </>
        ) : publicState.phase === 'day' ? (
          <>
            <div className="ag-mafia-footer-meta">
              {canVoteToday ? (
                <button
                  type="button"
                  className={`ag-mafia-btn is-skip${
                    myCurrentDayVote === MAFIA_SKIP_VOTE_TARGET ? ' is-active' : ''
                  }`}
                  aria-pressed={myCurrentDayVote === MAFIA_SKIP_VOTE_TARGET}
                  onClick={() => {
                    onPlaySound?.('click')
                    onDayVote(MAFIA_SKIP_VOTE_TARGET)
                  }}
                >
                  <SkipForward size={14} aria-hidden="true" />
                  <span>
                    Skip Vote
                    {dayVoteTally.skipVoters.length > 0
                      ? ` (${dayVoteTally.skipVoters.length})`
                      : ''}
                  </span>
                </button>
              ) : (
                <span>
                  {!isSeated
                    ? 'Spectating'
                    : !amAlive
                      ? 'Eliminated · Watching'
                      : 'Day discussion'}
                  {dayVoteTally.skipVoters.length > 0
                    ? ` · Skip (${dayVoteTally.skipVoters.length})`
                    : ''}
                </span>
              )}
            </div>

            <div className="ag-mafia-footer-actions">
              {session.isHost && (
                <button
                  type="button"
                  className="ag-mafia-btn"
                  onClick={() => {
                    onPlaySound?.('click')
                    onAdvancePhase()
                  }}
                >
                  <FastForward size={13} aria-hidden="true" />
                  <span>End Day</span>
                </button>
              )}
              {isSeated && (
                <button
                  type="button"
                  className="ag-mafia-btn is-ghost"
                  onClick={() => {
                    onPlaySound?.('click')
                    onLeave()
                  }}
                >
                  <LogOut size={13} aria-hidden="true" />
                  <span>Leave</span>
                </button>
              )}
            </div>
          </>
        ) : publicState.phase === 'night' ? (
          <>
            <div className="ag-mafia-footer-meta">
              <span>
                {canActAtNight
                  ? myCurrentNightTarget
                    ? `${nightActionVerb} locked`
                    : `Choose a player to ${nightActionVerb.toLowerCase()}`
                  : !isSeated
                    ? 'Spectating night phase'
                    : !amAlive
                      ? 'Eliminated · Watching'
                      : 'Resting until Dawn…'}
              </span>
              {publicState.nightExpectedCount > 0 && (
                <span className="mono tabular">
                  · {publicState.nightSubmittedCount}/{publicState.nightExpectedCount} ready
                </span>
              )}
            </div>

            <div className="ag-mafia-footer-actions">
              {session.isHost && (
                <button
                  type="button"
                  className="ag-mafia-btn"
                  onClick={() => {
                    onPlaySound?.('click')
                    onAdvancePhase()
                  }}
                >
                  <FastForward size={13} aria-hidden="true" />
                  <span>End Night</span>
                </button>
              )}
              {isSeated && (
                <button
                  type="button"
                  className="ag-mafia-btn is-ghost"
                  onClick={() => {
                    onPlaySound?.('click')
                    onLeave()
                  }}
                >
                  <LogOut size={13} aria-hidden="true" />
                  <span>Leave</span>
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="ag-mafia-footer-meta">
              <span
                className={`ag-mafia-winner-text ${
                  publicState.winner === 'mafia' ? 'is-mafia' : 'is-town'
                }`}
              >
                <Trophy size={14} aria-hidden="true" />
                <span>{publicState.winner === 'mafia' ? 'Mafia Victory!' : 'Town Victory!'}</span>
              </span>
            </div>
            <div className="ag-mafia-footer-actions">
              {session.isHost && (
                <button
                  type="button"
                  className="ag-mafia-btn is-primary"
                  onClick={() => {
                    onPlaySound?.('click')
                    onRestart()
                  }}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>Play Again</span>
                </button>
              )}
              <button
                type="button"
                className="ag-mafia-btn is-ghost"
                onClick={() => {
                  onPlaySound?.('click')
                  onLeave()
                }}
              >
                <LogOut size={13} aria-hidden="true" />
                <span>Leave</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default MafiaTableView
