import React, { useEffect, useMemo, useRef, useState } from 'react'
import { identiconDataUrl } from '../utils/identicon.ts'
import { useOptionalContentFilter } from './ContentFilterContext.tsx'

export interface AvatarImgProps {
  pubkey: string
  pictureUrl?: string | null
  alt?: string
  className?: string
  width?: number
  height?: number
  loading?: 'lazy' | 'eager'
  style?: React.CSSProperties
}

const MAX_AUTO_RETRIES = 2
const TIMED_RETRY_DELAY_MS = 4000

const avatarVisibility = new WeakMap<Element, (visible: boolean) => void>()
let avatarObserver: IntersectionObserver | undefined

function sanitizeHttpsPictureUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

interface AvatarRetryState {
  url: string
  failed: boolean
  attempt: number
  timedRetryUsed: boolean
  onlineRetryUsed: boolean
}

export const AvatarImg: React.FC<AvatarImgProps> = ({
  pubkey,
  pictureUrl,
  alt,
  className,
  width,
  height,
  loading,
  style,
}) => {
  const ctx = useOptionalContentFilter()
  const validPictureUrl = useMemo(() => sanitizeHttpsPictureUrl(pictureUrl), [pictureUrl])
  const [retryState, setRetryState] = useState<AvatarRetryState>({
    url: '',
    failed: false,
    attempt: 0,
    timedRetryUsed: false,
    onlineRetryUsed: false,
  })
  const [failedSafeBlobUrl, setFailedSafeBlobUrl] = useState<string | null>(null)
  const fallbackSrc = useMemo(() => identiconDataUrl(pubkey || 'anon'), [pubkey])

  const normalizedPk = (pubkey || '').trim().toLowerCase()
  const isSelf = Boolean(ctx && normalizedPk && ctx.ownPubkeys.has(normalizedPk))
  const isBlocked = Boolean(
    ctx?.isPeerBlocked && normalizedPk && !isSelf && ctx.isPeerBlocked(normalizedPk)
  )
  const needsScreening = Boolean(
    ctx &&
      validPictureUrl &&
      !isBlocked &&
      ctx.contentFilter.shouldScreenMedia(normalizedPk, isSelf)
  )
  const cacheKey = validPictureUrl ? `avatar:${validPictureUrl}` : null

  const verdict =
    needsScreening && cacheKey && ctx
      ? (ctx.contentFilter.verdicts[cacheKey] ?? ctx.contentFilter.getVerdict(cacheKey))
      : null
  const safeObjUrl =
    needsScreening && cacheKey && ctx
      ? ctx.contentFilter.getSafeImageObjectUrl(cacheKey)
      : null

  const imageRef = useRef<HTMLImageElement>(null)
  const [inView, setInView] = useState(false)
  const observe = needsScreening && loading !== 'eager' && typeof IntersectionObserver !== 'undefined'
  const useScreenedSafeBlob = Boolean(
    needsScreening && !isBlocked && verdict?.status === 'safe' && verdict.safe &&
      !verdict.flagged && safeObjUrl && failedSafeBlobUrl !== safeObjUrl
  )

  // Wait until the avatar is near the viewport before fetching it for screening.
  useEffect(() => {
    const image = imageRef.current
    if (!observe || !image) return
    avatarObserver ??= new IntersectionObserver(entries => {
      for (const entry of entries) avatarVisibility.get(entry.target)?.(entry.isIntersecting)
    }, { rootMargin: '200px' })
    avatarVisibility.set(image, setInView)
    avatarObserver.observe(image)
    return () => {
      avatarObserver?.unobserve(image)
      avatarVisibility.delete(image)
    }
  }, [observe, useScreenedSafeBlob, safeObjUrl])

  useEffect(() => {
    if (!ctx || !needsScreening || !validPictureUrl || !cacheKey || (observe && !inView)) return
    const currentVerdict =
      ctx.contentFilter.verdicts[cacheKey] ?? ctx.contentFilter.getVerdict(cacheKey)
    const currentSafeUrl = ctx.contentFilter.getSafeImageObjectUrl(cacheKey)
    const shouldStart =
      !currentVerdict ||
      currentVerdict.status === 'idle' ||
      (currentVerdict.status === 'safe' && !currentSafeUrl)
    if (!shouldStart) return

    void ctx.contentFilter.screenExternalImageUrl(
      cacheKey,
      validPictureUrl,
      normalizedPk || 'anon',
      { pinSafeUrl: false }
    )
  }, [ctx, needsScreening, validPictureUrl, cacheKey, normalizedPk, verdict?.status, safeObjUrl, observe, inView])

  const stateMatchesUrl = Boolean(validPictureUrl && retryState.url === validPictureUrl)
  const isFailed = stateMatchesUrl ? retryState.failed : false
  const attempt = stateMatchesUrl ? retryState.attempt : 0
  const timedRetryUsed = stateMatchesUrl ? retryState.timedRetryUsed : false
  const onlineRetryUsed = stateMatchesUrl ? retryState.onlineRetryUsed : false

  // Direct-load auto-retry ONLY when screening is NOT required (trusted peers / own avatar)
  useEffect(() => {
    if (!validPictureUrl || !isFailed || needsScreening || isBlocked) return
    if (attempt >= MAX_AUTO_RETRIES) return

    let timerId: number | null = null
    if (
      !timedRetryUsed &&
      attempt < 1 &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      timerId = window.setTimeout(() => {
        setRetryState((prev) => {
          if (prev.url !== validPictureUrl || !prev.failed || prev.timedRetryUsed) return prev
          if (prev.attempt >= MAX_AUTO_RETRIES) return prev
          return {
            ...prev,
            failed: false,
            timedRetryUsed: true,
            attempt: prev.attempt + 1,
          }
        })
      }, TIMED_RETRY_DELAY_MS)
    }

    const onOnline = () => {
      setRetryState((prev) => {
        if (prev.url !== validPictureUrl || !prev.failed || prev.onlineRetryUsed) return prev
        if (prev.attempt >= MAX_AUTO_RETRIES) return prev
        return {
          ...prev,
          failed: false,
          onlineRetryUsed: true,
          attempt: prev.attempt + 1,
        }
      })
    }

    window.addEventListener('online', onOnline)
    return () => {
      if (timerId !== null) window.clearTimeout(timerId)
      window.removeEventListener('online', onOnline)
    }
  }, [validPictureUrl, isFailed, needsScreening, isBlocked, attempt, timedRetryUsed, onlineRetryUsed])

  const useDirectRemote = Boolean(!needsScreening && !isBlocked && validPictureUrl && !isFailed)

  const src = useScreenedSafeBlob && safeObjUrl
    ? safeObjUrl
    : useDirectRemote && validPictureUrl
      ? validPictureUrl
      : fallbackSrc

  const imgKey = useScreenedSafeBlob && safeObjUrl
    ? `safe:${safeObjUrl}`
    : useDirectRemote && validPictureUrl
      ? `${validPictureUrl}#${attempt}`
      : 'fallback'

  return (
    <img
      key={imgKey}
      ref={imageRef}
      src={src}
      data-fallback={imgKey === 'fallback' || undefined}
      alt={alt ?? ''}
      width={width}
      height={height}
      loading={loading ?? 'lazy'}
      decoding="async"
      referrerPolicy="no-referrer"
      className={className}
      style={{ objectFit: 'cover', ...style }}
      onError={() => {
        if (useScreenedSafeBlob && safeObjUrl) {
          setFailedSafeBlobUrl(safeObjUrl)
          return
        }
        if (useDirectRemote && validPictureUrl) {
          setRetryState((prev) =>
            prev.url === validPictureUrl
              ? { ...prev, failed: true }
              : {
                  url: validPictureUrl,
                  failed: true,
                  attempt: 0,
                  timedRetryUsed: false,
                  onlineRetryUsed: false,
                }
          )
        }
      }}
    />
  )
}
