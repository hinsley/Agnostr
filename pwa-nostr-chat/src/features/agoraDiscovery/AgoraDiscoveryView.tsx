import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  Compass,
  EyeOff,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import type { AgnostrEngine } from '../../types/protocol.ts'
import { getProfileDisplayName, sanitizeHttpUrl } from '../../lib/agoraProtocol.ts'
import { identiconDataUrl, shortPubkey } from '../../utils/identicon.ts'
import type { SoundCue } from '../../utils/sound.ts'
import { useFollowGraph } from './useFollowGraph.ts'
import { FollowGraphCanvas } from './FollowGraphCanvas.tsx'
import { FollowGraphInspector } from './FollowGraphInspector.tsx'
import './agoraDiscovery.css'

export interface AgoraDiscoveryViewProps {
  engine: AgnostrEngine
  initialRootPubkey?: string | null
  onConsumedInitialRoot?: () => void
  onOpenProfile: (pubkey: string) => void
  onOpenThread: (noteId: string) => void
  onOpenDm: (pubkey: string, nickname?: string) => void
  onPlaySound?: (cue: SoundCue) => void
}

const SearchMatchAvatar: React.FC<{
  engine: AgnostrEngine
  pubkey: string
  picture?: string
  alt: string
}> = ({ engine, pubkey, picture, alt }) => {
  const { contentFilter } = engine
  const pk = pubkey.trim().toLowerCase()
  const safeHttpsUrl = useMemo(() => {
    const clean = sanitizeHttpUrl(picture)
    return clean && clean.startsWith('https://') ? clean : null
  }, [picture])
  const cacheKey = safeHttpsUrl ? `agora-img:${pk || 'anon'}:${safeHttpsUrl}` : ''
  const verdict = cacheKey ? contentFilter.getVerdict(cacheKey) : null
  const safeBlobUrl =
    verdict?.status === 'safe' ? contentFilter.getSafeImageObjectUrl(cacheKey) : null

  return (
    <img
      src={safeBlobUrl || identiconDataUrl(pk || 'anon')}
      alt={alt}
      className="ag-agora-avatar ag-agora-avatar-xs"
    />
  )
}

export const AgoraDiscoveryView: React.FC<AgoraDiscoveryViewProps> = ({
  engine,
  initialRootPubkey = null,
  onConsumedInitialRoot,
  onOpenProfile,
  onOpenThread,
  onOpenDm,
  onPlaySound,
}) => {
  const { agora } = engine
  const graph = useFollowGraph({ engine, initialRootPubkey })

  const [query, setQuery] = useState('')
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [activeMatchIdx, setActiveMatchIdx] = useState(-1)
  const [resolvingSearch, setResolvingSearch] = useState(false)
  const searchWrapRef = useRef<HTMLDivElement | null>(null)

  const { recenterOn } = graph

  // Consume deep-linked "Graph" root trigger from a Profile header
  useEffect(() => {
    const clean = initialRootPubkey?.trim().toLowerCase()
    if (!clean) return
    onConsumedInitialRoot?.()
  }, [initialRootPubkey, onConsumedInitialRoot])

  // Close search dropdown on outside click
  useEffect(() => {
    if (!dropdownOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [dropdownOpen])

  const searchMatches = useMemo(() => {
    const q = query.trim()
    if (!q) return []
    return graph.searchProfiles(q).slice(0, 7)
  }, [graph, query])

  const handlePickStartPubkey = useCallback(
    async (pubkey: string) => {
      onPlaySound?.('click')
      setDropdownOpen(false)
      setActiveMatchIdx(-1)
      setQuery('')
      await recenterOn(pubkey)
    },
    [onPlaySound, recenterOn]
  )

  const handleSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = query.trim()
    if (!trimmed || resolvingSearch) return

    if (activeMatchIdx >= 0 && activeMatchIdx < searchMatches.length) {
      await handlePickStartPubkey(searchMatches[activeMatchIdx].pubkey)
      return
    }

    setResolvingSearch(true)
    try {
      const resolved = await graph.resolveStartInput(trimmed)
      if (resolved) {
        await handlePickStartPubkey(resolved)
      } else {
        engine.pushToast(
          'info',
          'Profile not found',
          'Try pasting a full npub, nprofile, hex pubkey, or an exact name.'
        )
      }
    } finally {
      setResolvingSearch(false)
    }
  }

  const handleToggleExpand = useCallback(
    (pubkey: string) => {
      const lower = pubkey.toLowerCase()
      const target = graph.nodes.find((n) => n.pubkey.toLowerCase() === lower)
      if (!target) return
      if (target.expanded) {
        graph.collapseNode(lower)
      } else {
        void graph.expandNode(lower)
      }
    },
    [graph]
  )

  const myPk = agora.myPubkey.trim().toLowerCase()
  const showBreadcrumbs = graph.breadcrumbs.length > 1 || graph.rootPubkey.toLowerCase() !== myPk

  return (
    <div className="ag-fg-root" aria-label="Agora Follow Graph Explorer">
      {/* 1. Top Bar: Title + Live Counter + "Start from anyone…" Search */}
      <header className="ag-fg-topbar">
        <div className="ag-fg-title-group">
          <span className="ag-fg-title-icon" aria-hidden="true">
            <Compass size={16} />
          </span>
          <div className="ag-fg-title-copy">
            <div className="ag-fg-title-row">
              <h2 className="ag-fg-title">Follow Graph</h2>
              <span className="ag-fg-beta-pill">BETA</span>
            </div>
            <span className="ag-fg-stats tabular" aria-live="polite">
              {graph.nodes.length} {graph.nodes.length === 1 ? 'person' : 'people'} ·{' '}
              {graph.edges.length} {graph.edges.length === 1 ? 'link' : 'links'}
            </span>
          </div>
        </div>

        <div className="ag-fg-search-wrap" ref={searchWrapRef}>
          <form className="ag-fg-search-form" onSubmit={(e) => void handleSearchSubmit(e)}>
            {resolvingSearch ? (
              <Loader2 size={14} className="ag-fg-search-icon ag-agora-spin" aria-hidden="true" />
            ) : (
              <Search size={14} className="ag-fg-search-icon" aria-hidden="true" />
            )}
            <input
              type="text"
              className="ag-fg-search-input"
              value={query}
              onFocus={() => {
                if (query.trim()) setDropdownOpen(true)
              }}
              onChange={(e) => {
                setQuery(e.target.value)
                setActiveMatchIdx(-1)
                setDropdownOpen(Boolean(e.target.value.trim()))
              }}
              onKeyDown={(e) => {
                if (!dropdownOpen || searchMatches.length === 0) return
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setActiveMatchIdx((idx) => (idx + 1) % searchMatches.length)
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setActiveMatchIdx((idx) => (idx <= 0 ? searchMatches.length - 1 : idx - 1))
                } else if (e.key === 'Escape') {
                  setDropdownOpen(false)
                  setActiveMatchIdx(-1)
                }
              }}
              placeholder="Start from anyone… (name or npub)"
              aria-label="Start follow graph from any name or npub"
              autoComplete="off"
            />
            {query && (
              <button
                type="button"
                className="ag-fg-search-clear"
                onClick={() => {
                  setQuery('')
                  setDropdownOpen(false)
                  setActiveMatchIdx(-1)
                }}
                aria-label="Clear search"
              >
                <X size={13} />
              </button>
            )}
          </form>

          {dropdownOpen && searchMatches.length > 0 && (
            <div className="ag-fg-search-dropdown" role="listbox" aria-label="Profile suggestions">
              {searchMatches.map((match, idx) => (
                <button
                  key={match.pubkey}
                  type="button"
                  role="option"
                  aria-selected={idx === activeMatchIdx}
                  className={`ag-fg-search-option${idx === activeMatchIdx ? ' active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    void handlePickStartPubkey(match.pubkey)
                  }}
                >
                  <SearchMatchAvatar
                    engine={engine}
                    pubkey={match.pubkey}
                    picture={match.picture}
                    alt={match.displayName}
                  />
                  <div className="ag-fg-search-option-text">
                    <span className="ag-fg-search-option-name truncate">{match.displayName}</span>
                    <span className="ag-fg-search-option-sub truncate">
                      {match.nip05 || shortPubkey(match.pubkey)}
                    </span>
                  </div>
                  {match.isFollowing && <span className="ag-fg-search-tag">Following</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      {/* 2. Compact Sub-bar: Breadcrumbs + Toggle Pills + Reset */}
      <div className="ag-fg-subbar">
        <nav className="ag-fg-breadcrumbs" aria-label="Graph navigation history">
          {showBreadcrumbs ? (
            graph.breadcrumbs.map((pk, idx) => {
              const lower = pk.toLowerCase()
              const isCurrent = idx === graph.breadcrumbs.length - 1
              const label =
                lower === myPk
                  ? 'You'
                  : `@${getProfileDisplayName(agora.getProfile(lower), lower)}`
              return (
                <React.Fragment key={`${lower}-${idx}`}>
                  {idx > 0 && <ChevronRight size={12} className="ag-fg-crumb-sep" aria-hidden="true" />}
                  <button
                    type="button"
                    className={`ag-fg-crumb-btn${isCurrent ? ' active' : ''}`}
                    disabled={isCurrent}
                    onClick={() => {
                      onPlaySound?.('click')
                      void graph.jumpToBreadcrumb(idx)
                    }}
                  >
                    <span className="truncate">{label}</span>
                  </button>
                </React.Fragment>
              )
            })
          ) : (
            <span className="ag-fg-crumb-hint">Click to inspect · Double-click to expand follows</span>
          )}
        </nav>

        <div className="ag-fg-toggles" role="group" aria-label="Graph view options">
          <button
            type="button"
            className={`ag-fg-pill-toggle${graph.hideFollowing ? ' active' : ''}`}
            aria-pressed={graph.hideFollowing}
            onClick={() => {
              onPlaySound?.('click')
              graph.setHideFollowing(!graph.hideFollowing)
            }}
            title="Softly dim accounts you already follow so new people stand out"
          >
            <EyeOff size={12} aria-hidden="true" />
            <span>Dim following</span>
          </button>

          <button
            type="button"
            className={`ag-fg-pill-toggle${graph.highlightShared ? ' active' : ''}`}
            aria-pressed={graph.highlightShared}
            onClick={() => {
              onPlaySound?.('click')
              graph.setHighlightShared(!graph.highlightShared)
            }}
            title="Highlight accounts followed by 2 or more people in the current graph"
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>Highlight shared</span>
          </button>

          <button
            type="button"
            className="ag-fg-pill-toggle"
            onClick={() => {
              onPlaySound?.('click')
              void graph.resetGraph()
            }}
            title="Reset graph back to your own follows"
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* 3. Main Interactive Stage: Canvas + Inspector */}
      <div className="ag-fg-stage">
        <FollowGraphCanvas
          engine={engine}
          nodes={graph.nodes}
          edges={graph.edges}
          selectedPubkey={graph.selectedPubkey}
          hideFollowing={graph.hideFollowing}
          highlightShared={graph.highlightShared}
          layoutTick={graph.layoutTick}
          onSelectNode={graph.selectNode}
          onToggleExpand={handleToggleExpand}
          onSetNodePosition={graph.setNodePosition}
          onPlaySound={onPlaySound}
        />

        <FollowGraphInspector
          engine={engine}
          node={graph.selectedNode}
          samplePosts={graph.selectedSamplePosts}
          incomingEndorsers={graph.selectedIncomingEndorsers}
          onSelectNode={graph.selectNode}
          onExpandNode={graph.expandNode}
          onLoadMore={graph.loadMoreForNode}
          onCollapseNode={graph.collapseNode}
          onRecenterOn={graph.recenterOn}
          onOpenProfile={onOpenProfile}
          onOpenThread={onOpenThread}
          onOpenDm={onOpenDm}
          onPlaySound={onPlaySound}
        />
      </div>
    </div>
  )
}

export default AgoraDiscoveryView
