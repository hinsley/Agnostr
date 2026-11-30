import React, { useEffect, useState } from 'react'
import { ExternalLink, Heart, Info, MessageCircle, Repeat2 } from 'lucide-react'
import {
  fetchPostCardPreview,
  getCachedPostCardPreview,
  type PostCardPreview,
  type PostEmbedMedia,
  type PostLinkRef,
} from '../lib/postEmbed'
import type { LightboxImagePayload } from './ImageLightboxModal'

export interface PostEmbedCardProps {
  link: PostLinkRef
  onOpenLightbox?: (payload: LightboxImagePayload) => void
  onOpenExternalUrl?: (url: string) => void
}

function formatMetricCount(count: number): string {
  if (count >= 1_000_000) {
    const val = count / 1_000_000
    return `${val >= 10 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}M`
  }
  if (count >= 1_000) {
    const val = count / 1_000
    return `${val >= 10 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}K`
  }
  return String(count)
}

function formatCompactPostDate(unixSec?: number): string {
  if (!unixSec) return ''
  try {
    const nowSec = Math.floor(Date.now() / 1000)
    const diff = nowSec - unixSec
    if (diff >= 0 && diff < 60) return 'now'
    if (diff >= 0 && diff < 3600) return `${Math.floor(diff / 60)}m`
    if (diff >= 0 && diff < 86400) return `${Math.floor(diff / 3600)}h`
    const d = new Date(unixSec * 1000)
    const sameYear = d.getFullYear() === new Date().getFullYear()
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    })
  } catch {
    return ''
  }
}

function getInitials(name: string, handle: string): string {
  const src = (name || handle || '?').trim().replace(/^@+/, '')
  const parts = src.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase()
  }
  return src.slice(0, 2).toUpperCase() || '?'
}

export const PostEmbedCard: React.FC<PostEmbedCardProps> = React.memo(
  ({ link, onOpenLightbox, onOpenExternalUrl }) => {
    const [fetched, setFetched] = useState<{
      statusId: string
      card: PostCardPreview | null
    } | null>(() => {
      const cached = getCachedPostCardPreview(link.statusId)
      return cached !== undefined ? { statusId: link.statusId, card: cached } : null
    })
    const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null)

    const { statusId, handle, canonicalUrl, rawUrl } = link

    useEffect(() => {
      const cached = getCachedPostCardPreview(statusId)
      if (cached !== undefined) return

      let active = true
      void fetchPostCardPreview({ statusId, handle, canonicalUrl, rawUrl }).then((result) => {
        if (!active) return
        setFetched({ statusId, card: result })
      })

      return () => {
        active = false
      }
    }, [statusId, handle, canonicalUrl, rawUrl])

    const cachedSync = getCachedPostCardPreview(link.statusId)
    const card =
      cachedSync !== undefined
        ? cachedSync
        : fetched?.statusId === link.statusId
          ? fetched.card
          : null

    if (!card) return null

    const showAvatarImg = Boolean(
      card.authorAvatarUrl && failedAvatarUrl !== card.authorAvatarUrl
    )
    const dateLabel = formatCompactPostDate(card.createdAt)
    const hasMetrics = Boolean(
      (card.replies ?? 0) > 0 || (card.retweets ?? 0) > 0 || (card.likes ?? 0) > 0
    )

    const handleOpenPostUrl = (e: React.MouseEvent<HTMLAnchorElement>, url: string) => {
      e.stopPropagation()
      if (onOpenExternalUrl) {
        e.preventDefault()
        onOpenExternalUrl(url)
      }
    }

    const handleOpenPhoto = (mediaItem: PostEmbedMedia) => {
      const photos = card.media.filter((item) => item.type === 'image')
      const clickedIndex = Math.max(
        0,
        photos.findIndex((p) => p.url === mediaItem.url)
      )
      if (onOpenLightbox && photos.length > 0) {
        const gallery = photos.map((photo) => ({
          blobUrl: photo.url,
          image: {
            url: photo.url,
            mime: 'image/jpeg',
            size: 0,
            width: photo.width ?? 0,
            height: photo.height ?? 0,
            sha256: '',
          },
          caption: photo.alt || card.text || undefined,
        }))
        const activePhoto = gallery[clickedIndex] ?? gallery[0]
        onOpenLightbox({
          blobUrl: activePhoto.blobUrl,
          image: activePhoto.image,
          senderDisplayHandle: `@${card.authorHandle}`,
          caption: activePhoto.caption,
          gallery: gallery.length > 1 ? gallery : undefined,
          initialIndex: clickedIndex,
        })
      } else if (typeof window !== 'undefined') {
        window.open(mediaItem.url, '_blank', 'noopener,noreferrer')
      }
    }

    return (
      <div
        className="ag-post-embed"
        role="region"
        aria-label={`Post preview by ${card.authorName}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ag-post-embed-head">
          <div className="ag-post-embed-author-wrap">
            {showAvatarImg ? (
              <img
                src={card.authorAvatarUrl}
                alt=""
                width={24}
                height={24}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="ag-post-embed-avatar"
                onError={() => setFailedAvatarUrl(card.authorAvatarUrl ?? null)}
              />
            ) : (
              <span className="ag-post-embed-avatar-fallback" aria-hidden="true">
                {getInitials(card.authorName, card.authorHandle)}
              </span>
            )}
            <div className="ag-post-embed-author">
              <span className="ag-post-embed-name truncate">{card.authorName}</span>
              <span className="ag-post-embed-handle truncate">@{card.authorHandle}</span>
              {dateLabel && (
                <span className="ag-post-embed-date" aria-label={`Posted ${dateLabel}`}>
                  · {dateLabel}
                </span>
              )}
            </div>
          </div>

          <a
            href={card.url}
            target="_blank"
            rel="noopener noreferrer"
            className="ag-post-embed-ext"
            title="Open post"
            aria-label={`Open post by @${card.authorHandle}`}
            onClick={(e) => handleOpenPostUrl(e, card.url)}
          >
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        </div>

        {card.text && <p className="ag-post-embed-text">{card.text}</p>}

        {card.media.length > 0 && (
          <div
            className="ag-post-embed-media"
            data-count={Math.min(card.media.length, 4)}
          >
            {card.media.map((item, idx) =>
              item.type === 'image' ? (
                <button
                  key={`${item.url}-${idx}`}
                  type="button"
                  className="ag-post-embed-photo-btn"
                  onClick={(e) => {
                    e.stopPropagation()
                    handleOpenPhoto(item)
                  }}
                  aria-label={item.alt ? `View image: ${item.alt}` : 'View image fullscreen'}
                >
                  <img
                    src={item.url}
                    alt={item.alt || ''}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="ag-post-embed-photo"
                  />
                </button>
              ) : (
                <div key={`${item.url}-${idx}`} className="ag-post-embed-video-wrap">
                  <video
                    className="ag-post-embed-video"
                    src={item.url}
                    poster={item.thumbnailUrl}
                    controls
                    playsInline
                    preload="metadata"
                    muted={item.type === 'gif'}
                    loop={item.type === 'gif'}
                  />
                  {item.type === 'gif' && (
                    <span className="ag-post-embed-media-badge" aria-hidden="true">
                      GIF
                    </span>
                  )}
                </div>
              )
            )}
          </div>
        )}

        {card.quote && (
          <a
            href={card.quote.url}
            target="_blank"
            rel="noopener noreferrer"
            className="ag-post-embed-quote"
            onClick={(e) => handleOpenPostUrl(e, card.quote!.url)}
          >
            <div className="ag-post-embed-quote-head">
              <span className="ag-post-embed-quote-name truncate">{card.quote.authorName}</span>
              <span className="ag-post-embed-quote-handle truncate">
                @{card.quote.authorHandle}
              </span>
            </div>
            {card.quote.text && (
              <p className="ag-post-embed-quote-text">{card.quote.text}</p>
            )}
          </a>
        )}

        {card.communityNote && (
          <div className="ag-post-embed-note" role="note">
            <div className="ag-post-embed-note-head">
              <Info size={12} aria-hidden="true" />
              <span>Readers added context</span>
            </div>
            <p className="ag-post-embed-note-text">{card.communityNote}</p>
          </div>
        )}

        {hasMetrics && (
          <div className="ag-post-embed-metrics tabular" aria-label="Post engagement">
            {card.replies !== undefined && card.replies > 0 && (
              <span className="ag-post-embed-metric" title={`${card.replies.toLocaleString()} replies`}>
                <MessageCircle size={12} aria-hidden="true" />
                <span>{formatMetricCount(card.replies)}</span>
              </span>
            )}
            {card.retweets !== undefined && card.retweets > 0 && (
              <span className="ag-post-embed-metric" title={`${card.retweets.toLocaleString()} reposts`}>
                <Repeat2 size={12} aria-hidden="true" />
                <span>{formatMetricCount(card.retweets)}</span>
              </span>
            )}
            {card.likes !== undefined && card.likes > 0 && (
              <span className="ag-post-embed-metric" title={`${card.likes.toLocaleString()} likes`}>
                <Heart size={12} aria-hidden="true" />
                <span>{formatMetricCount(card.likes)}</span>
              </span>
            )}
          </div>
        )}
      </div>
    )
  }
)

PostEmbedCard.displayName = 'PostEmbedCard'

export default PostEmbedCard
