import React, { useEffect, useMemo, useState } from 'react'
import { identiconDataUrl } from '../utils/identicon.ts'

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
  const validPictureUrl = useMemo(() => sanitizeHttpsPictureUrl(pictureUrl), [pictureUrl])
  const [retryState, setRetryState] = useState<AvatarRetryState>({
    url: '',
    failed: false,
    attempt: 0,
    timedRetryUsed: false,
    onlineRetryUsed: false,
  })
  const fallbackSrc = useMemo(() => identiconDataUrl(pubkey || 'anon'), [pubkey])

  const stateMatchesUrl = Boolean(validPictureUrl && retryState.url === validPictureUrl)
  const isFailed = stateMatchesUrl ? retryState.failed : false
  const attempt = stateMatchesUrl ? retryState.attempt : 0
  const timedRetryUsed = stateMatchesUrl ? retryState.timedRetryUsed : false
  const onlineRetryUsed = stateMatchesUrl ? retryState.onlineRetryUsed : false

  // Recover cleanly from transient offline / CDN hiccups without looping on genuinely dead URLs
  useEffect(() => {
    if (!validPictureUrl || !isFailed) return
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
  }, [validPictureUrl, isFailed, attempt, timedRetryUsed, onlineRetryUsed])

  const useRemote = Boolean(validPictureUrl && !isFailed)
  const src = useRemote && validPictureUrl ? validPictureUrl : fallbackSrc

  return (
    <img
      key={useRemote && validPictureUrl ? `${validPictureUrl}#${attempt}` : 'fallback'}
      src={src}
      alt={alt ?? ''}
      width={width}
      height={height}
      loading={loading ?? 'lazy'}
      decoding="async"
      referrerPolicy="no-referrer"
      className={className}
      style={{ objectFit: 'cover', ...style }}
      onError={() => {
        if (useRemote && validPictureUrl) {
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
