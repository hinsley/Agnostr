import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Check, Copy, WifiOff, X } from 'lucide-react'
import type { DeliveryFailureInfo } from '../types/protocol'

export interface MessageFailureDetailsProps {
  failure: DeliveryFailureInfo
  onClose: () => void
}

function formatRelayHost(rawUrl: string): string {
  const clean = rawUrl.trim()
  if (!clean) return 'relay'
  try {
    return new URL(clean).host || clean
  } catch {
    return clean.replace(/^wss?:\/\//i, '').replace(/\/+$/, '') || clean
  }
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  return kb < 10 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`
}

function formatClockTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return ''
  }
}

function formatSkewLabel(skewSec: number): string {
  const sign = skewSec >= 0 ? '+' : '-'
  const abs = Math.abs(Math.round(skewSec))
  if (abs < 60) return `${sign}${abs}s`
  const mins = Math.floor(abs / 60)
  const rem = abs % 60
  if (mins < 60) return rem > 0 ? `${sign}${mins}m${rem}s` : `${sign}${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${sign}${hrs}h${remMins}m` : `${sign}${hrs}h`
}

function getFailureHeading(failure: DeliveryFailureInfo): string {
  const attempt = Math.max(1, failure.attemptCount || 1)
  if (failure.stage === 'sign') return `Signing failed · Attempt #${attempt}`
  if (failure.stage === 'encrypt') return `Encryption failed · Attempt #${attempt}`
  if (failure.stage === 'upload') return `Upload failed · Attempt #${attempt}`
  const accepted = failure.acceptedRelays?.length ?? 0
  const rejected = failure.rejectedRelays.length
  const total = accepted + rejected
  if (total > 0) {
    return `${accepted}/${total} relays accepted · Attempt #${attempt}`
  }
  return failure.stage === 'network'
    ? `Network unavailable · Attempt #${attempt}`
    : `Delivery failed · Attempt #${attempt}`
}

/**
 * Formats a sanitized plain-text diagnostics report containing ZERO message
 * plaintext, ZERO private keys, and ZERO group/invite secrets.
 */
function formatSanitizedDiagnostics(failure: DeliveryFailureInfo): string {
  const lines: string[] = ['Agnostr Send Failure Diagnostics']
  if (failure.protocol) lines.push(`Protocol: ${failure.protocol}`)
  lines.push(`Stage: ${failure.stage}`)
  lines.push(`Attempts: ${Math.max(1, failure.attemptCount || 1)}`)
  if (typeof failure.eventKind === 'number') {
    lines.push(`Event Kind: ${failure.eventKind}`)
  }
  if (typeof failure.eventBytes === 'number') {
    lines.push(`Event Size: ${formatByteSize(failure.eventBytes)} (${failure.eventBytes} B)`)
  }
  const attemptedIso = new Date(failure.attemptedAt).toISOString()
  lines.push(`Attempted (UTC): ${attemptedIso}`)
  if (typeof failure.eventCreatedAt === 'number' && Number.isFinite(failure.eventCreatedAt)) {
    const eventIso = new Date(failure.eventCreatedAt * 1000).toISOString()
    const skewSec = failure.eventCreatedAt - Math.round(failure.attemptedAt / 1000)
    lines.push(`Event Timestamp (UTC): ${eventIso} (clock skew: ${formatSkewLabel(skewSec)})`)
  }
  if (typeof failure.online === 'boolean') {
    lines.push(`Online: ${failure.online ? 'yes' : 'no (offline)'}`)
  }
  lines.push(`Summary: ${failure.summary}`)
  if (failure.hint) {
    lines.push(`Hint: ${failure.hint}`)
  }
  if (failure.rejectedRelays.length > 0 || (failure.acceptedRelays?.length ?? 0) > 0) {
    lines.push('Relays:')
    for (const r of failure.rejectedRelays) {
      lines.push(`  ${formatRelayHost(r.url)} -> ${r.reason}`)
    }
    for (const u of failure.acceptedRelays ?? []) {
      lines.push(`  ${formatRelayHost(u)} -> accepted`)
    }
  }
  return lines.join('\n')
}

export function MessageFailureDetails({ failure, onClose }: MessageFailureDetailsProps) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const handleCopy = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation()
      const text = formatSanitizedDiagnostics(failure)
      navigator.clipboard?.writeText(text).catch(() => {})
      setCopied(true)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1500)
    },
    [failure],
  )

  const heading = getFailureHeading(failure)
  const localClock = formatClockTime(failure.attemptedAt)
  const skewSec =
    typeof failure.eventCreatedAt === 'number' && Number.isFinite(failure.eventCreatedAt)
      ? failure.eventCreatedAt - Math.round(failure.attemptedAt / 1000)
      : 0
  const showClockSkew = Math.abs(skewSec) >= 30

  return (
    <div
      className="ag-msg-fail-details"
      role="region"
      aria-label="Message send failure details"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ag-msg-fail-head">
        <span className="ag-msg-fail-title">{heading}</span>
        <div className="ag-msg-fail-head-actions">
          <button
            type="button"
            className={`ag-msg-fail-action-btn ${copied ? 'is-copied' : ''}`}
            onClick={handleCopy}
            title="Copy sanitized send failure diagnostics"
            aria-label="Copy diagnostics"
          >
            {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            className="ag-msg-fail-action-btn is-icon"
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
            title="Close failure details"
            aria-label="Close failure details"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      {failure.hint && (
        <div className="ag-msg-fail-hint">
          <AlertCircle size={12} className="ag-msg-fail-hint-icon" aria-hidden="true" />
          <span>{failure.hint}</span>
        </div>
      )}

      {failure.rejectedRelays.length > 0 ? (
        <ul className="ag-msg-fail-relays" aria-label="Per-relay rejection details">
          {failure.rejectedRelays.map((entry, idx) => (
            <li key={`${entry.url}-${idx}`} className="ag-msg-fail-relay-row">
              <span className="ag-msg-fail-relay-host mono">{formatRelayHost(entry.url)}</span>
              <span className="ag-msg-fail-relay-reason">{entry.reason}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="ag-msg-fail-summary">{failure.summary}</p>
      )}

      <div className="ag-msg-fail-meta mono">
        {typeof failure.eventKind === 'number' && <span>kind {failure.eventKind}</span>}
        {typeof failure.eventBytes === 'number' && <span>{formatByteSize(failure.eventBytes)}</span>}
        {failure.protocol && <span>{failure.protocol}</span>}
        {localClock && <span>{localClock}</span>}
        {failure.online === false && (
          <span className="ag-msg-fail-offline">
            <WifiOff size={10} aria-hidden="true" />
            <span>offline</span>
          </span>
        )}
        {showClockSkew && (
          <span className="ag-msg-fail-skew">clock skew {formatSkewLabel(skewSec)}</span>
        )}
      </div>
    </div>
  )
}

export default MessageFailureDetails
