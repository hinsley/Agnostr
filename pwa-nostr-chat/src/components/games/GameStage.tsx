import '../../styles/games.css'
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  CircleDot,
  Crown,
  Eye,
  Gamepad2,
  Minimize2,
  Maximize2,
  Paintbrush,
  Phone,
  Spade,
  X,
} from 'lucide-react'
import type { AgnostrEngine } from '../../types/protocol.ts'
import type {
  ActiveGameSession,
  GameEngine,
  GameKind,
} from '../../types/games.ts'
import {
  parseChessSessionState,
  parseGoSessionState,
  parseMafiaSessionState,
  parsePokerSessionState,
  parseQuickdrawSessionState,
} from './gameStageState'
import { formatBitchatChannelLabel } from '../../lib/bitchatChannel.ts'
import { useBackHandler } from '../../hooks/useBackNavigation.ts'
import type { SoundCue } from '../../utils/sound.ts'
import { ChessBoardView } from './ChessBoardView.tsx'
import { GoBoardView } from './GoBoardView.tsx'
import { PokerTableView } from './PokerTableView.tsx'

const MafiaTableView = lazy(() =>
  import('./MafiaTableView.tsx').then((m) => ({ default: m.MafiaTableView })),
)
const QuickdrawTableView = lazy(() =>
  import('./QuickdrawTableView.tsx').then((m) => ({ default: m.QuickdrawTableView })),
)

export interface GameStageProps {
  engine: AgnostrEngine
  games: GameEngine
  floatingDock?: HTMLElement | null
  chatDock?: HTMLElement | null
  roomTileDock?: HTMLElement | null
  modalOverRoomCall?: boolean
  onOpenInChat?: (session: ActiveGameSession, maximize?: boolean) => void
  compactCallDocks?: {
    video: (el: HTMLDivElement | null) => void
    controls: (el: HTMLDivElement | null) => void
  }
  onPlaySound?: (cue: SoundCue) => void
}

function formatScoreNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '')
}

function renderGameIcon(kind: GameKind, size = 15) {
  if (kind === 'chess') return <Crown size={size} />
  if (kind === 'go') return <CircleDot size={size} />
  if (kind === 'poker') return <Spade size={size} />
  if (kind === 'mafia') return <Eye size={size} />
  if (kind === 'quickdraw') return <Paintbrush size={size} />
  return <Gamepad2 size={size} />
}

interface SessionDisplayMeta {
  title: string
  scopeLabel: string
  subtitle: string
  statusLabel: string
  headerStatus: string | null
  isMyTurn: boolean
  isFinished: boolean
  isWaiting: boolean
}

function computeSessionMeta(
  session: ActiveGameSession,
  engine: AgnostrEngine,
): SessionDisplayMeta {
  let scopeLabel = session.title
  if (session.scope === 'dm') {
    const clean = session.opponentDisplayName.trim() || 'Peer'
    scopeLabel = clean.startsWith('@') ? clean : `@${clean}`
  } else if (session.scope === 'geo') {
    scopeLabel = formatBitchatChannelLabel(session.targetId)
  } else {
    const srv = engine.servers.joinedServers.find((s) => s.id === session.targetId)
    scopeLabel = srv?.name || session.title || 'Group'
  }

  if (session.kind === 'chess') {
    const st = parseChessSessionState(session)
    const isWaiting = session.status === 'inviting'
    const isFinished = session.status === 'finished' || st.status === 'finished'
    const isMyTurn = !isWaiting && !isFinished && st.turn === session.localColor
    const statusLabel = isWaiting
      ? 'Invited'
      : isFinished
        ? 'Finished'
        : isMyTurn
          ? 'Your turn'
          : "Opponent's turn"
    const headerStatus = isWaiting
      ? 'Invited'
      : isFinished
        ? 'Finished'
        : isMyTurn
          ? 'Your turn'
          : null
    return {
      title: 'Chess',
      scopeLabel,
      subtitle: scopeLabel,
      statusLabel,
      headerStatus,
      isMyTurn,
      isFinished,
      isWaiting,
    }
  }

  if (session.kind === 'go') {
    const st = parseGoSessionState(session)
    const isWaiting = session.status === 'inviting'
    const isFinished = session.status === 'finished' || st.phase === 'finished'
    const isScoring = !isWaiting && !isFinished && st.phase === 'scoring'
    const isMyTurn =
      !isWaiting &&
      !isFinished &&
      ((st.phase === 'playing' && st.turn === session.localColor) ||
        (isScoring && !st.scoreAcceptedBy[session.localColor]))
    const statusLabel = isWaiting
      ? 'Invited'
      : isFinished
        ? 'Finished'
        : isScoring
          ? 'Scoring'
          : isMyTurn
            ? 'Your turn'
            : "Opponent's turn"
    const headerStatus = isWaiting
      ? 'Invited'
      : isFinished
        ? 'Finished'
        : isScoring
          ? 'Scoring'
          : isMyTurn
            ? 'Your turn'
            : null
    const rulesLabel = session.goConfig.scoring === 'chinese' ? 'Chinese' : 'Japanese'
    const goMeta = `Komi ${formatScoreNum(session.goConfig.komi)}${
      session.goConfig.handicap >= 2 ? ` · H${session.goConfig.handicap}` : ''
    } · ${rulesLabel}`
    return {
      title: `Go ${session.goConfig.boardSize}×${session.goConfig.boardSize}`,
      scopeLabel,
      subtitle: `${scopeLabel} · ${goMeta}`,
      statusLabel,
      headerStatus,
      isMyTurn,
      isFinished,
      isWaiting,
    }
  }

  if (session.kind === 'mafia') {
    const mfState = parseMafiaSessionState(session)
    const localPk = session.localPubkey.trim().toLowerCase()
    const isFinished = session.status === 'finished' || mfState?.phase === 'finished'
    const me = mfState?.players.find((p) => p.pubkey.toLowerCase() === localPk)
    const myRole =
      session.mySecret && mfState && session.mySecret.roundId === mfState.roundId
        ? session.mySecret.role
        : null
    const needsDayVote = Boolean(
      !isFinished &&
        mfState?.phase === 'day' &&
        me?.alive &&
        !mfState.dayVotes[localPk],
    )
    const needsNightAction = Boolean(
      !isFinished &&
        mfState?.phase === 'night' &&
        me?.alive &&
        (myRole === 'mafia' || myRole === 'doctor' || myRole === 'detective') &&
        !session.myNightTarget,
    )
    const isMyTurn = needsDayVote || needsNightAction
    const statusLabel = isFinished
      ? mfState?.winner === 'mafia'
        ? 'Mafia Wins'
        : 'Town Wins'
      : !mfState
        ? 'Connecting…'
        : mfState.phase === 'lobby'
          ? `Lobby · ${mfState.players.length}/${mfState.config.maxPlayers}`
          : mfState.phase === 'night'
            ? `Night ${mfState.dayNumber}`
            : `Day ${mfState.dayNumber}`
    const headerStatus = isFinished
      ? 'Finished'
      : !mfState
        ? 'Connecting…'
        : needsDayVote
          ? 'Your vote'
          : needsNightAction
            ? 'Your turn'
            : null
    const subtitle = mfState
      ? `${scopeLabel} · ${mfState.players.length} ${mfState.players.length === 1 ? 'player' : 'players'}`
      : scopeLabel
    return {
      title: 'Mafia',
      scopeLabel,
      subtitle,
      statusLabel,
      headerStatus,
      isMyTurn,
      isFinished,
      isWaiting: false,
    }
  }

  if (session.kind === 'quickdraw') {
    const qdState = parseQuickdrawSessionState(session)
    const localPk = session.localPubkey.trim().toLowerCase()
    const isFinished = session.status === 'finished' || qdState?.phase === 'finished'
    const isDrawer = Boolean(qdState?.drawerPubkey && qdState.drawerPubkey.toLowerCase() === localPk)
    const isMyTurn = Boolean(
      !isFinished &&
        qdState &&
        isDrawer &&
        (qdState.phase === 'choosing' || qdState.phase === 'drawing'),
    )
    const statusLabel = isFinished
      ? 'Finished'
      : !qdState
        ? 'Connecting…'
        : qdState.phase === 'lobby'
          ? `Lobby · ${qdState.players.length}/${qdState.config.maxPlayers}`
          : isMyTurn
            ? qdState.phase === 'choosing'
              ? 'Pick a word'
              : 'Your turn to draw'
            : `Round ${Math.max(1, qdState.round)}/${qdState.totalRounds}`
    const headerStatus = isFinished
      ? 'Finished'
      : !qdState
        ? 'Connecting…'
        : isMyTurn
          ? qdState.phase === 'choosing'
            ? 'Pick word'
            : 'Drawing'
          : null
    const subtitle = qdState
      ? qdState.phase === 'lobby'
        ? `${scopeLabel} · ${qdState.players.length}/${qdState.config.maxPlayers}`
        : `${scopeLabel} · R${Math.max(1, qdState.round)}/${qdState.totalRounds}`
      : scopeLabel
    return {
      title: 'Quickdraw',
      scopeLabel,
      subtitle,
      statusLabel,
      headerStatus,
      isMyTurn,
      isFinished,
      isWaiting: false,
    }
  }

  const pkState = parsePokerSessionState(session)
  const localPk = session.localPubkey.trim().toLowerCase()
  const isFinished = session.status === 'finished' || pkState?.phase === 'finished'
  const isLive = Boolean(
    pkState &&
      (pkState.phase === 'preflop' ||
        pkState.phase === 'flop' ||
        pkState.phase === 'turn' ||
        pkState.phase === 'river'),
  )
  const isMyTurn = Boolean(
    !isFinished && isLive && pkState?.actingPubkey?.toLowerCase() === localPk,
  )
  const statusLabel = isFinished
    ? 'Finished'
    : !pkState
      ? 'Connecting…'
      : pkState.phase === 'lobby'
        ? `Lobby · ${pkState.seats.length}/${pkState.maxSeats}`
        : pkState.phase === 'showdown'
          ? 'Showdown'
          : isMyTurn
            ? 'Your turn'
            : `Hand #${pkState.handNumber}`
  const headerStatus = isFinished
    ? 'Finished'
    : !pkState
      ? 'Connecting…'
      : pkState.phase === 'showdown'
        ? 'Showdown'
        : isMyTurn
          ? 'Your turn'
          : null
  const subtitle = pkState
    ? `${scopeLabel} · ${pkState.smallBlind}/${pkState.bigBlind}`
    : scopeLabel
  return {
    title: "Texas Hold'em",
    scopeLabel,
    subtitle,
    statusLabel,
    headerStatus,
    isMyTurn,
    isFinished,
    isWaiting: false,
  }
}

export function GameStage({
  engine,
  games,
  floatingDock,
  chatDock,
  roomTileDock,
  modalOverRoomCall,
  onOpenInChat,
  compactCallDocks,
  onPlaySound,
}: GameStageProps) {
  const [confirmClose, setConfirmClose] = useState(false)

  const allSessions = useMemo(
    () => Object.values(games.activeGamesByScope),
    [games.activeGamesByScope],
  )

  const focusedSession = games.focusedScopeKey ? games.activeGamesByScope[games.focusedScopeKey] : null
  const inRoomTile = roomTileDock !== undefined
  const compact = inRoomTile || games.minimized
  // A compact board belongs to the chat layout or a matching call tile, never a floating window.
  const boardTarget = inRoomTile ? roomTileDock
    : !chatDock || compact ? chatDock
      : typeof document !== 'undefined' ? document.body : null
  const showBoard = Boolean(focusedSession && boardTarget)
  const activeCall = engine.calls.activeCall

  // Prioritize a session where it's your turn when minimized across multiple active scopes
  const pillSessions = useMemo(() => {
    const ranked = allSessions.filter((s) => !(showBoard || inRoomTile) || s.scopeKey !== games.focusedScopeKey).map((s) => ({
      session: s,
      meta: computeSessionMeta(s, engine),
    }))
    ranked.sort((a, b) => {
      if (a.meta.isMyTurn !== b.meta.isMyTurn) return a.meta.isMyTurn ? -1 : 1
      if (a.session.scopeKey === games.focusedScopeKey) return -1
      if (b.session.scopeKey === games.focusedScopeKey) return 1
      return b.session.updatedAtMs - a.session.updatedAtMs
    })
    return ranked
  }, [showBoard, inRoomTile, allSessions, engine, games.focusedScopeKey])

  // Reset close confirmation when switching/minimizing sessions
  const focusedKey = focusedSession?.scopeKey ?? null
  useEffect(() => {
    setConfirmClose(false)
  }, [focusedKey, showBoard, compact])

  // Prefetch kind:0 profile pictures for local user, DM opponent, and all seated room game players
  const focusedRoomSeatPubkeysKey = useMemo(() => {
    if (!focusedSession) return ''
    if (focusedSession.kind === 'poker') {
      const pkState = parsePokerSessionState(focusedSession)
      if (!pkState) return ''
      return pkState.seats
        .map((s) => s.pubkey.trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join(',')
    }
    if (focusedSession.kind === 'mafia') {
      const mfState = parseMafiaSessionState(focusedSession)
      if (!mfState) return ''
      return mfState.players
        .map((p) => p.pubkey.trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join(',')
    }
    if (focusedSession.kind === 'quickdraw') {
      const qdState = parseQuickdrawSessionState(focusedSession)
      if (!qdState) return ''
      return qdState.players
        .map((p) => p.pubkey.trim().toLowerCase())
        .filter(Boolean)
        .sort()
        .join(',')
    }
    return ''
  }, [focusedSession])

  const hasFocusedSession = Boolean(focusedSession)
  const myMasterPubkey = engine.identity.masterPubkey
  const focusedOpponentPubkey =
    focusedSession && focusedSession.scope === 'dm' ? focusedSession.opponentPubkey : null
  const ensureProfilePictures = engine.ensureProfilePictures

  useEffect(() => {
    if (!hasFocusedSession) return
    const pks: string[] = []
    if (myMasterPubkey) pks.push(myMasterPubkey)
    if (focusedOpponentPubkey) pks.push(focusedOpponentPubkey)
    if (focusedRoomSeatPubkeysKey) {
      for (const pk of focusedRoomSeatPubkeysKey.split(',')) {
        if (pk) pks.push(pk)
      }
    }
    if (pks.length > 0) {
      ensureProfilePictures(pks)
    }
  }, [
    hasFocusedSession,
    myMasterPubkey,
    focusedOpponentPubkey,
    focusedRoomSeatPubkeysKey,
    ensureProfilePictures,
  ])

  // Back/Escape dismiss the expanded dialog to the dock, never dismiss the dock itself.
  useBackHandler(showBoard && !compact, () => games.setMinimized(true))

  useEffect(() => {
    if (!showBoard || compact) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onPlaySound?.('click')
        games.setMinimized(true)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [showBoard, compact, games, onPlaySound])

  if (typeof document === 'undefined') return null

  const myDisplayName =
    engine.identity.nickname.trim() || engine.identity.activeDisplayHandle || 'You'
  const myAvatarUrl = myMasterPubkey ? engine.getProfilePicture(myMasterPubkey) : undefined

  // Use the original centered game dialog when expanded; only compact play shares chat space.
  let visibleBoard: React.ReactNode = null
  if (showBoard && focusedSession) {
    const meta = computeSessionMeta(focusedSession, engine)
    const focusedLocalPk = focusedSession.localPubkey.trim().toLowerCase()
    const isRoomGame =
      focusedSession.kind === 'poker' ||
      focusedSession.kind === 'mafia' ||
      focusedSession.kind === 'quickdraw'
    const isSeatedInFocusedRoomGame =
      focusedSession.kind === 'poker'
        ? Boolean(
            parsePokerSessionState(focusedSession)?.seats.some(
              (seat) => seat.pubkey.toLowerCase() === focusedLocalPk,
            ),
          )
        : focusedSession.kind === 'mafia'
          ? Boolean(
              parseMafiaSessionState(focusedSession)?.players.some(
                (p) => p.pubkey.toLowerCase() === focusedLocalPk,
              ),
            )
          : focusedSession.kind === 'quickdraw'
            ? Boolean(
                parseQuickdrawSessionState(focusedSession)?.players.some(
                  (p) => p.pubkey.toLowerCase() === focusedLocalPk,
                ),
              )
            : true
    const watchingRoomGame = isRoomGame && !isSeatedInFocusedRoomGame

    const resolveAvatar = (pk: string) =>
      engine.getProfilePicture(pk) ??
      (pk.trim().toLowerCase() === focusedLocalPk ? myAvatarUrl : undefined)

    const handleResize = () => {
      onPlaySound?.('click')
      if (compact && !chatDock) onOpenInChat?.(focusedSession, true)
      else games.setMinimized(!compact)
    }

    const handleCloseImmediate = () => {
      onPlaySound?.('click')
      setConfirmClose(false)
      if (focusedSession.kind === 'poker') {
        void games.leavePokerTable(focusedSession.scopeKey)
      } else if (focusedSession.kind === 'mafia') {
        void games.leaveMafiaGame(focusedSession.scopeKey)
      } else if (focusedSession.kind === 'quickdraw') {
        void games.leaveQuickdrawGame(focusedSession.scopeKey)
      } else {
        void games.endGame(focusedSession.scopeKey)
      }
    }

    const handleStartQuickVoiceCall = () => {
      onPlaySound?.('click')
      if (focusedSession.scope === 'dm') {
        void engine.calls.startDmCall(
          focusedSession.opponentPubkey,
          'audio',
          focusedSession.opponentDisplayName,
        )
      } else if (focusedSession.scope === 'geo') {
        void engine.calls.joinGeoCall(focusedSession.targetId, 'audio')
      } else {
        void engine.calls.joinServerCall(focusedSession.targetId, 'audio')
      }
    }

    let boardBody: React.ReactNode = null
    if (focusedSession.kind === 'chess') {
      const chessState = parseChessSessionState(focusedSession)
      boardBody = (
        <ChessBoardView
          state={chessState}
          myColor={focusedSession.localColor}
          myDisplayName={myDisplayName}
          myPubkey={myMasterPubkey}
          myAvatarUrl={myAvatarUrl}
          opponentDisplayName={focusedSession.opponentDisplayName}
          opponentPubkey={focusedSession.opponentPubkey}
          opponentAvatarUrl={engine.getProfilePicture(focusedSession.opponentPubkey)}
          waitingForOpponent={focusedSession.status === 'inviting'}
          onMove={(move) => {
            onPlaySound?.('click')
            void games.makeChessMove(focusedSession.scopeKey, move)
          }}
          onOfferDraw={() => {
            onPlaySound?.('click')
            void games.offerDraw(focusedSession.scopeKey)
          }}
          onRespondDraw={(accept) => {
            onPlaySound?.('click')
            void games.respondDrawOffer(focusedSession.scopeKey, accept)
          }}
          onResign={() => {
            onPlaySound?.('click')
            void games.resignGame(focusedSession.scopeKey)
          }}
        />
      )
    } else if (focusedSession.kind === 'go') {
      const goState = parseGoSessionState(focusedSession)
      boardBody = (
        <GoBoardView
          state={goState}
          myColor={focusedSession.localColor}
          myDisplayName={myDisplayName}
          myPubkey={myMasterPubkey}
          myAvatarUrl={myAvatarUrl}
          opponentDisplayName={focusedSession.opponentDisplayName}
          opponentPubkey={focusedSession.opponentPubkey}
          opponentAvatarUrl={engine.getProfilePicture(focusedSession.opponentPubkey)}
          waitingForOpponent={focusedSession.status === 'inviting'}
          onPlayMove={(move) => {
            onPlaySound?.('click')
            void games.makeGoMove(focusedSession.scopeKey, move)
          }}
          onToggleDeadGroup={(row, col) => {
            onPlaySound?.('click')
            void games.toggleGoDeadStone(focusedSession.scopeKey, row, col)
          }}
          onAcceptScore={() => {
            onPlaySound?.('click')
            void games.acceptGoScore(focusedSession.scopeKey)
          }}
          onResumeScoring={() => {
            onPlaySound?.('click')
            void games.resumeGoGame(focusedSession.scopeKey)
          }}
          onResign={() => {
            onPlaySound?.('click')
            void games.resignGame(focusedSession.scopeKey)
          }}
        />
      )
    } else if (focusedSession.kind === 'mafia') {
      const mafiaState = parseMafiaSessionState(focusedSession)
      boardBody = mafiaState ? (
        <Suspense fallback={<div className="ag-game-loading-state">Loading Mafia…</div>}>
          <MafiaTableView
            session={focusedSession}
            publicState={mafiaState}
            compact={compact}
            isSeated={isSeatedInFocusedRoomGame}
            onJoin={() => {
              void games.joinMafiaGame(
                focusedSession.scope,
                focusedSession.targetId,
                focusedSession.gameId,
              )
            }}
            onLeave={() => {
              void games.leaveMafiaGame(focusedSession.scopeKey)
            }}
            onStart={() => {
              void games.startMafiaGame(focusedSession.scopeKey)
            }}
            onNightAction={(targetPubkey) => {
              void games.submitMafiaNightAction(focusedSession.scopeKey, targetPubkey)
            }}
            onDayVote={(targetPubkey) => {
              void games.submitMafiaDayVote(focusedSession.scopeKey, targetPubkey)
            }}
            onAdvancePhase={() => {
              void games.advanceMafiaPhase(focusedSession.scopeKey)
            }}
            onRestart={() => {
              void games.restartMafiaGame(focusedSession.scopeKey)
            }}
            resolveAvatar={resolveAvatar}
            onPlaySound={onPlaySound}
          />
        </Suspense>
      ) : (
        <div className="ag-game-loading-state">Syncing Mafia state…</div>
      )
    } else if (focusedSession.kind === 'quickdraw') {
      const quickdrawState = parseQuickdrawSessionState(focusedSession)
      boardBody = quickdrawState ? (
        <Suspense fallback={<div className="ag-game-loading-state">Loading Quickdraw…</div>}>
          <QuickdrawTableView
            session={focusedSession}
            publicState={quickdrawState}
            compact={compact}
            isSeated={isSeatedInFocusedRoomGame}
            onJoin={() => {
              void games.joinQuickdrawGame(
                focusedSession.scope,
                focusedSession.targetId,
                focusedSession.gameId,
              )
            }}
            onLeave={() => {
              void games.leaveQuickdrawGame(focusedSession.scopeKey)
            }}
            onStart={() => {
              void games.startQuickdrawGame(focusedSession.scopeKey)
            }}
            onChooseWord={(choiceIndex) => {
              void games.chooseQuickdrawWord(focusedSession.scopeKey, choiceIndex)
            }}
            onStroke={(stroke) => {
              void games.sendQuickdrawStroke(focusedSession.scopeKey, stroke)
            }}
            onCanvasOp={(op) => {
              void games.sendQuickdrawCanvasOp(focusedSession.scopeKey, op)
            }}
            onGuess={(guess) => {
              void games.submitQuickdrawGuess(focusedSession.scopeKey, guess)
            }}
            onRestart={() => {
              void games.restartQuickdrawGame(focusedSession.scopeKey)
            }}
            resolveAvatar={resolveAvatar}
            onPlaySound={onPlaySound}
          />
        </Suspense>
      ) : (
        <div className="ag-game-loading-state">Syncing Quickdraw state…</div>
      )
    } else {
      const pokerState = parsePokerSessionState(focusedSession)
      const myHoleCards =
        pokerState &&
        !watchingRoomGame &&
        focusedSession.myHoleCards &&
        focusedSession.myHoleHandNumber === pokerState.handNumber
          ? focusedSession.myHoleCards
          : null

      boardBody = pokerState ? (
        <PokerTableView
          compact={compact}
          state={pokerState}
          myPubkey={focusedSession.localPubkey}
          myHoleCards={myHoleCards}
          isHost={focusedSession.isHost}
          getAvatarUrl={resolveAvatar}
          onJoinSeat={() => {
            onPlaySound?.('click')
            void games.joinPokerTable(
              focusedSession.scope,
              focusedSession.targetId,
              focusedSession.tableId,
            )
          }}
          onLeaveSeat={() => {
            onPlaySound?.('click')
            void games.leavePokerTable(focusedSession.scopeKey)
          }}
          onStartHand={() => {
            onPlaySound?.('click')
            void games.startPokerHand(focusedSession.scopeKey)
          }}
          onAction={(action) => {
            onPlaySound?.('click')
            void games.sendPokerAction(focusedSession.scopeKey, action)
          }}
          myVoteTargets={focusedSession.myVoteTargets ?? []}
          onVoteOut={(target) => { void games.voteOutPokerPlayer(focusedSession.scopeKey, target) }}
        />
      ) : (
        <div className="ag-game-loading-state">Syncing table state…</div>
      )
    }

    const board = (
      <section key={focusedSession.gameId}
        className={`ag-game-stage-panel is-${focusedSession.kind} ${compact
          ? `is-compact ${inRoomTile ? 'ag-game-in-call' : 'ag-game-in-chat'}` : 'ag-game-modal-frame'}`}
        role={compact ? 'region' : 'dialog'}
        aria-modal={compact ? undefined : true}
        aria-label={`${meta.title} · ${meta.scopeLabel}`}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ag-game-stage-head">
          <div className="ag-game-stage-head-left">
            <span className="ag-game-stage-icon" aria-hidden="true">
              {renderGameIcon(focusedSession.kind, 14)}
            </span>
            <span className="ag-game-stage-title truncate">{meta.title}</span>
            <span
              className="ag-game-scope-pill ag-game-stage-sub mono truncate"
              title={meta.subtitle}
            >
              {meta.subtitle}
            </span>
          </div>

          <div className="ag-game-stage-head-actions">
            {watchingRoomGame && !meta.isFinished && <span className="ag-game-status-pill">Watching</span>}
            {meta.headerStatus && (
              <span
                className={`ag-game-status-pill${meta.isMyTurn ? ' is-my-turn' : ''}${
                  meta.isFinished ? ' is-finished' : ''
                }${meta.isWaiting ? ' is-waiting' : ''}`}
              >
                {meta.isMyTurn && <span className="ag-game-mini-turn-dot" aria-hidden="true" />}
                <span>{meta.headerStatus}</span>
              </span>
            )}

            {!activeCall && (
              <button
                type="button"
                className="ag-game-head-btn icon-only"
                onClick={handleStartQuickVoiceCall}
                title={`Start voice call in ${meta.scopeLabel}`}
                aria-label={`Start voice call in ${meta.scopeLabel}`}
              >
                <Phone size={14} />
              </button>
            )}

            <button
              type="button"
              className="ag-game-head-btn icon-only"
              onClick={handleResize}
              title={compact ? 'Expand game' : 'Minimize game'}
              aria-label={compact ? 'Expand game' : 'Minimize game'}
            >
              {compact ? <Maximize2 size={14} /> : <Minimize2 size={14} />}
            </button>

            {confirmClose && !meta.isFinished ? (
              <div className="ag-game-close-confirm">
                <button
                  type="button"
                  className="ag-game-head-btn is-danger"
                  onClick={handleCloseImmediate}
                >
                  {focusedSession.kind === 'poker'
                    ? 'Leave table'
                    : isRoomGame
                      ? 'Leave game'
                      : 'End'}
                </button>
                <button
                  type="button"
                  className="ag-game-head-btn"
                  onClick={() => setConfirmClose(false)}
                >
                  Keep
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="ag-game-head-btn icon-only"
                onClick={() => {
                  if (meta.isFinished || watchingRoomGame) {
                    handleCloseImmediate()
                  } else {
                    onPlaySound?.('click')
                    setConfirmClose(true)
                  }
                }}
                title={
                  meta.isFinished || watchingRoomGame
                    ? 'Close game'
                    : focusedSession.kind === 'poker'
                      ? 'Leave table'
                      : isRoomGame
                        ? 'Leave game'
                        : 'End game'
                }
                aria-label={
                  meta.isFinished || watchingRoomGame
                    ? 'Close game'
                    : focusedSession.kind === 'poker'
                      ? 'Leave table'
                      : isRoomGame
                        ? 'Leave game'
                        : 'End game'
                }
              >
                <X size={15} />
              </button>
            )}
          </div>
        </header>

        {compactCallDocks && (
          <div className="ag-game-compact-media">
            <div className="ag-game-video-dock" ref={compactCallDocks.video} />
            <div className="ag-game-compact-call-controls" ref={compactCallDocks.controls} />
          </div>
        )}
        <div className="ag-game-stage-body">{boardBody}</div>
      </section>
    )
    if (boardTarget) {
      visibleBoard = createPortal(compact ? board : (
        <div className={`ag-game-modal-backdrop${modalOverRoomCall ? ' is-over-room-call' : ''}`}
          role="presentation" onClick={handleResize}>
          {board}
        </div>
      ), boardTarget, 'game-board')
    }
  }

  if (floatingDock && pillSessions.length) {
    return <>{visibleBoard}{createPortal(
      <div className="ag-game-dock-list" aria-label="Background games" role="region">
        {pillSessions.map(({ session: pillSession, meta }) => (
          <div
            key={pillSession.scopeKey}
            className={`ag-game-mini-pill${meta.isMyTurn ? ' is-my-turn' : ''}${
              meta.isFinished ? ' is-finished' : ''
            }`}
            role="region"
            aria-label={`Background game: ${meta.title} (${meta.scopeLabel})`}
          >
            <button
              type="button"
              className="ag-game-mini-main"
              onClick={() => {
                onPlaySound?.('click')
                onOpenInChat?.(pillSession)
              }}
              title={`Resume ${meta.title} · ${meta.scopeLabel}`}
            >
              <span className="ag-game-mini-icon" aria-hidden="true">
                {renderGameIcon(pillSession.kind, 14)}
              </span>
              <span className="ag-game-mini-copy">
                <span className="ag-game-mini-title-row">
                  <span className="ag-game-mini-title truncate">{meta.title}</span>
                  <span className="ag-game-mini-scope mono truncate">{meta.scopeLabel}</span>
                </span>
                <span className="ag-game-mini-meta">
                  {meta.isMyTurn && <span className="ag-game-mini-turn-dot" aria-hidden="true" />}
                  <span>{meta.isMyTurn ? 'Your turn' : meta.statusLabel}</span>
                </span>
              </span>
            </button>

            {meta.isFinished && (
              <button
                type="button"
                className="ag-game-mini-dismiss"
                onClick={(e) => {
                  e.stopPropagation()
                  onPlaySound?.('click')
                  if (pillSession.kind === 'poker') {
                    void games.leavePokerTable(pillSession.scopeKey)
                  } else if (pillSession.kind === 'mafia') {
                    void games.leaveMafiaGame(pillSession.scopeKey)
                  } else if (pillSession.kind === 'quickdraw') {
                    void games.leaveQuickdrawGame(pillSession.scopeKey)
                  } else {
                    void games.endGame(pillSession.scopeKey)
                  }
                }}
                title="Dismiss finished game"
                aria-label="Dismiss finished game"
              >
                <X size={13} />
              </button>
            )}
          </div>
        ))}
      </div>,
      floatingDock,
    )}</>
  }

  return visibleBoard
}

export default GameStage
