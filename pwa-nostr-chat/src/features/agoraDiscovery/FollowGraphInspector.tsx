import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  BadgeCheck,
  Check,
  Compass,
  Crosshair,
  Expand,
  Loader2,
  MessageCircle,
  Minimize2,
  Plus,
  User,
  UserPlus,
  Users,
} from 'lucide-react'
import type { AgnostrEngine } from '../../types/protocol.ts'
import { getProfileDisplayName, sanitizeHttpUrl } from '../../lib/agoraProtocol.ts'
import { encodeNpubSafe } from '../../lib/identity.ts'
import { identiconDataUrl, shortPubkey } from '../../utils/identicon.ts'
import type { SoundCue } from '../../utils/sound.ts'
import type { FollowGraphNode, NodeSamplePostsState } from './types.ts'

export interface FollowGraphInspectorProps {
  engine: AgnostrEngine
  node: FollowGraphNode | null
  samplePosts: NodeSamplePostsState
  incomingEndorsers: string[]
  onSelectNode: (pubkey: string) => void
  onExpandNode: (pubkey: string) => Promise<void>
  onLoadMore: (pubkey: string) => void
  onCollapseNode: (pubkey: string) => void
  onRecenterOn: (pubkey: string) => Promise<void>
  onOpenProfile: (pubkey: string) => void
  onOpenThread: (noteId: string) => void
  onOpenDm: (pubkey: string, nickname?: string) => void
  onPlaySound?: (cue: SoundCue) => void
}

const MAX_SHOWN_PER_NODE = 60

function formatRelativeSeconds(tsSec: number): string {
  const nowSec = Math.floor(Date.now() / 1000)
  const diff = Math.max(0, nowSec - tsSec)
  if (diff < 45) return 'now'
  if (diff < 3600) return `${Math.floor(diff / 60)}m`
  if (diff < 86_400) return `${Math.floor(diff / 3600)}h`
  if (diff < 86_400 * 14) return `${Math.floor(diff / 86_400)}d`
  try {
    return new Date(tsSec * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  } catch {
    return `${Math.floor(diff / 86_400)}d`
  }
}

function formatNip05Display(raw: string | undefined): string | null {
  if (!raw) return null
  const clean = raw.trim()
  if (!clean) return null
  return clean.startsWith('_@') ? clean.slice(1) : clean
}

function truncateClean(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`
}

const InspectorAvatar: React.FC<{
  engine: AgnostrEngine
  pubkey: string
  picture?: string
  alt: string
}> = ({ engine, pubkey, picture, alt }) => {
  const { contentFilter } = engine
  const requestedRef = useRef<string | null>(null)
  const pk = pubkey.trim().toLowerCase()
  const safeHttpsUrl = useMemo(() => {
    const clean = sanitizeHttpUrl(picture)
    return clean && clean.startsWith('https://') ? clean : null
  }, [picture])
  const cacheKey = safeHttpsUrl ? `agora-img:${pk || 'anon'}:${safeHttpsUrl}` : ''
  const verdict = cacheKey ? contentFilter.getVerdict(cacheKey) : null
  const safeBlobUrl =
    verdict?.status === 'safe' ? contentFilter.getSafeImageObjectUrl(cacheKey) : null

  useEffect(() => {
    if (!safeHttpsUrl || !cacheKey) return
    if (requestedRef.current === cacheKey) return
    if (!contentFilter.getVerdict(cacheKey)) {
      requestedRef.current = cacheKey
      void contentFilter.screenExternalImageUrl(cacheKey, safeHttpsUrl, pk)
    }
  }, [cacheKey, contentFilter, pk, safeHttpsUrl])

  return (
    <img
      src={safeBlobUrl || identiconDataUrl(pk || 'anon')}
      alt={alt}
      className="ag-agora-avatar ag-agora-avatar-md"
    />
  )
}

export const FollowGraphInspector: React.FC<FollowGraphInspectorProps> = ({
  engine,
  node,
  samplePosts,
  incomingEndorsers,
  onSelectNode,
  onExpandNode,
  onLoadMore,
  onCollapseNode,
  onRecenterOn,
  onOpenProfile,
  onOpenThread,
  onOpenDm,
  onPlaySound,
}) => {
  const { agora } = engine
  const [followBusy, setFollowBusy] = useState(false)

  const pk = node?.pubkey.trim().toLowerCase() ?? ''
  const profile = pk ? agora.getProfile(pk) : null
  const isSelf = Boolean(pk && pk === agora.myPubkey.trim().toLowerCase())
  const displayName = pk ? (isSelf ? 'You' : getProfileDisplayName(profile, pk)) : ''
  const nip05Display = formatNip05Display(profile?.nip05)
  const nip05Verified = Boolean(
    pk && nip05Display && agora.nip05StatusByPubkey[pk] === 'verified'
  )
  const isFollowing = Boolean(pk && !isSelf && agora.isFollowing(pk))
  const npub = pk ? profile?.npub || encodeNpubSafe(pk) : ''

  useEffect(() => {
    if (!pk) return
    agora.ensureProfiles([pk, ...incomingEndorsers.slice(0, 6)])
    if (profile?.nip05) {
      agora.ensureNip05Verified(pk, profile.nip05)
    }
  }, [agora, incomingEndorsers, pk, profile?.nip05])

  if (!node) {
    return (
      <aside className="ag-fg-inspector is-empty" aria-label="Selected person inspector">
        <div className="ag-fg-inspector-placeholder">
          <Compass size={20} aria-hidden="true" />
          <p className="ag-fg-inspector-placeholder-title">Inspect anyone on the graph</p>
          <p className="ag-fg-inspector-placeholder-sub">
            Click a node to view their bio, mutual connections, and recent posts — or double-click
            to expand their follows.
          </p>
        </div>
      </aside>
    )
  }

  const remainingFollows =
    node.totalFollowsKnown !== null
      ? Math.max(0, Math.min(MAX_SHOWN_PER_NODE, node.totalFollowsKnown) - node.shownFollowsCount)
      : 0
  const canLoadMore =
    node.expanded &&
    node.totalFollowsKnown !== null &&
    node.totalFollowsKnown > node.shownFollowsCount &&
    node.shownFollowsCount < MAX_SHOWN_PER_NODE

  const visibleEndorsers = incomingEndorsers.slice(0, 4)
  const extraEndorserCount = Math.max(0, incomingEndorsers.length - visibleEndorsers.length)

  const handleToggleFollow = async () => {
    if (followBusy || isSelf) return
    setFollowBusy(true)
    try {
      await agora.toggleFollow(pk)
      onPlaySound?.('click')
    } finally {
      setFollowBusy(false)
    }
  }

  return (
    <aside className="ag-fg-inspector" aria-label={`Inspector for ${displayName}`}>
      {/* Selected Person Header */}
      <div className="ag-fg-insp-head">
        <button
          type="button"
          className="ag-fg-insp-identity-btn"
          onClick={() => {
            onPlaySound?.('click')
            onOpenProfile(pk)
          }}
        >
          <InspectorAvatar
            engine={engine}
            pubkey={pk}
            picture={profile?.picture}
            alt={displayName}
          />
          <div className="ag-fg-insp-identity">
            <div className="ag-fg-insp-name-row">
              <span className="ag-fg-insp-name truncate">{displayName}</span>
              {nip05Verified && (
                <BadgeCheck
                  size={14}
                  className="ag-agora-nip05-icon"
                  aria-label="Verified NIP-05"
                />
              )}
              {node.isRoot && <span className="ag-fg-role-pill">Root</span>}
            </div>
            <div className="ag-fg-insp-sub">
              {nip05Verified && nip05Display ? (
                <span className="ag-agora-nip05 verified truncate">{nip05Display}</span>
              ) : null}
              <span className="ag-fg-npub mono">{shortPubkey(npub)}</span>
              {node.totalFollowsKnown !== null && (
                <>
                  <span className="ag-agora-dot-sep">·</span>
                  <span className="tabular">{node.totalFollowsKnown} follows</span>
                </>
              )}
            </div>
          </div>
        </button>
      </div>

      {/* Bio (3-line clamp) */}
      {profile?.about?.trim() && <p className="ag-fg-insp-bio">{profile.about.trim()}</p>}

      {/* In-Graph Connections Chip */}
      {visibleEndorsers.length > 0 && (
        <div className="ag-fg-connections-chip">
          <Users size={12} className="ag-fg-connections-icon" aria-hidden="true" />
          <span className="ag-fg-connections-text">
            <span>Followed by </span>
            {visibleEndorsers.map((epk, idx) => {
              const ep = agora.getProfile(epk)
              const eName =
                epk.toLowerCase() === agora.myPubkey.toLowerCase()
                  ? 'You'
                  : getProfileDisplayName(ep, epk)
              return (
                <React.Fragment key={epk}>
                  {idx > 0 && <span>, </span>}
                  <button
                    type="button"
                    className="ag-fg-inline-person"
                    onClick={() => {
                      onPlaySound?.('click')
                      onSelectNode(epk)
                    }}
                  >
                    @{eName}
                  </button>
                </React.Fragment>
              )
            })}
            {extraEndorserCount > 0 && <span> +{extraEndorserCount} more</span>}
            <span> in this graph</span>
          </span>
        </div>
      )}

      {/* Primary Row: Graph Controls */}
      <div className="ag-fg-insp-controls" role="group" aria-label="Graph node controls">
        {!node.expanded ? (
          <button
            type="button"
            className="ag-fg-btn primary"
            disabled={node.loadingFollows}
            onClick={() => {
              onPlaySound?.('click')
              void onExpandNode(pk)
            }}
          >
            {node.loadingFollows ? (
              <Loader2 size={13} className="ag-agora-spin" />
            ) : (
              <Expand size={13} />
            )}
            <span>{node.loadingFollows ? 'Loading…' : 'Expand Follows'}</span>
          </button>
        ) : (
          <>
            {canLoadMore && (
              <button
                type="button"
                className="ag-fg-btn primary"
                onClick={() => {
                  onPlaySound?.('click')
                  onLoadMore(pk)
                }}
              >
                <Plus size={13} />
                <span>More ({remainingFollows} left)</span>
              </button>
            )}
            <button
              type="button"
              className="ag-fg-btn"
              onClick={() => {
                onPlaySound?.('click')
                onCollapseNode(pk)
              }}
            >
              <Minimize2 size={13} />
              <span>Collapse</span>
            </button>
          </>
        )}

        {!node.isRoot && (
          <button
            type="button"
            className="ag-fg-btn"
            onClick={() => {
              onPlaySound?.('click')
              void onRecenterOn(pk)
            }}
          >
            <Crosshair size={13} />
            <span>Re-center Here</span>
          </button>
        )}
      </div>

      {/* Secondary Row: Account Actions */}
      <div className="ag-fg-insp-actions" role="group" aria-label="Account actions">
        {!isSelf && (
          <button
            type="button"
            className={`ag-agora-follow-btn${isFollowing ? ' following' : ''}`}
            disabled={followBusy}
            onClick={() => void handleToggleFollow()}
          >
            {followBusy ? (
              <Loader2 size={13} className="ag-agora-spin" />
            ) : isFollowing ? (
              <Check size={13} />
            ) : (
              <UserPlus size={13} />
            )}
            <span>{isFollowing ? 'Following' : 'Follow'}</span>
          </button>
        )}
        <button
          type="button"
          className="ag-fg-btn subtle"
          onClick={() => {
            onPlaySound?.('click')
            onOpenProfile(pk)
          }}
        >
          <User size={13} />
          <span>Profile</span>
        </button>
        {!isSelf && (
          <button
            type="button"
            className="ag-fg-btn subtle"
            onClick={() => {
              onPlaySound?.('click')
              onOpenDm(pk, displayName)
            }}
          >
            <MessageCircle size={13} />
            <span>Message</span>
          </button>
        )}
      </div>

      {/* Lazy-Loaded Recent Posts */}
      <section className="ag-fg-posts-section" aria-label="Recent posts">
        <h3 className="ag-fg-posts-heading">Recent Posts</h3>

        {samplePosts.status === 'loading' ? (
          <div className="ag-fg-posts-skeletons" aria-busy="true">
            <div className="ag-fg-post-skel">
              <span className="ag-fg-skel-line w-85" />
              <span className="ag-fg-skel-line w-60" />
            </div>
            <div className="ag-fg-post-skel">
              <span className="ag-fg-skel-line w-92" />
              <span className="ag-fg-skel-line w-48" />
            </div>
          </div>
        ) : samplePosts.notes.length > 0 ? (
          <div className="ag-fg-posts-list">
            {samplePosts.notes.slice(0, 3).map((note) => (
              <button
                key={note.id}
                type="button"
                className="ag-fg-post-card"
                onClick={() => {
                  onPlaySound?.('click')
                  onOpenThread(note.id)
                }}
              >
                <p className="ag-fg-post-text">{truncateClean(note.content, 220)}</p>
                <span className="ag-fg-post-time tabular">
                  {formatRelativeSeconds(note.createdAt)}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="ag-fg-posts-empty">
            {samplePosts.status === 'error'
              ? 'Could not load recent posts from relays.'
              : 'No recent original posts found on connected relays.'}
          </p>
        )}
      </section>
    </aside>
  )
}

export default FollowGraphInspector
