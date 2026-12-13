import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, RefreshCw, Terminal, X } from 'lucide-react'
import { useBackHandler } from '../hooks/useBackNavigation.ts'
import { enrollmentCommand } from '../lib/aggregateSsh.ts'
import type { AggregateEngine, AggregateHostDevice, SshAccess, SshAction } from '../types/aggregate.ts'

interface Props {
  host: AggregateHostDevice
  manage: AggregateEngine['manageSsh']
  onClose: () => void
}

export function AggregateSsh({ host, manage, onClose }: Props) {
  const [access, setAccess] = useState<SshAccess | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [alias, setAlias] = useState('my-aggregate')
  const [copied, setCopied] = useState('')
  const [confirm, setConfirm] = useState('')
  const pk = host.hostPubkey
  const displayName = host.customLabel || host.name
  const command = access && enrollmentCommand(pk, access.fingerprint, alias)
  useBackHandler(true, onClose)

  const request = useCallback(async (action: SshAction) => {
    setBusy(true)
    setError('')
    setNotice('')
    setConfirm('')
    try {
      const reply = await manage(pk, action)
      setAccess(reply)
      if (reply.error) setError(reply.error)
      else if (action.action === 'approve') {
        setCode('')
        setName('')
        setNotice(action.name + ' can now connect. Return to that computer to finish setup.')
      } else if (action.action === 'revoke') setNotice('Access revoked. This computer can no longer connect.')
      else if (action.action === 'disconnect') setNotice('Session ended. The computer can reconnect.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not manage SSH access.')
    } finally {
      setBusy(false)
    }
  }, [manage, pk])

  useEffect(() => {
    void request({ action: 'list' })
  }, [request])
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [onClose])

  return createPortal(
    <div className="ag-agg-modal-backdrop" data-no-swipe="true" onClick={onClose}>
      <section className="ag-agg-modal ag-agg-ssh" role="dialog" aria-modal="true"
        aria-label={'SSH access to ' + displayName} onClick={e => e.stopPropagation()}>
        <header className="ag-agg-modal-head">
          <div className="ag-agg-modal-title-wrap">
            <span className="ag-agg-modal-icon"><Terminal size={17} /></span>
            <div>
              <h2 className="ag-agg-modal-title">SSH access</h2>
              <p className="ag-agg-modal-sub">{displayName}</p>
            </div>
          </div>
          <button className="ag-agg-icon-btn" onClick={onClose} aria-label="Close SSH access"><X size={16} /></button>
        </header>
        <div className="ag-agg-modal-body">
          <div className="ag-agg-ssh-row">
            <strong>Approved computers{access ? ' (' + access.clients.length + ')' : ''}</strong>
            <button className="ag-agg-btn sm" disabled={busy} onClick={() => void request({ action: 'list' })}>
              <RefreshCw size={13} className={busy ? 'ag-spin' : ''} /> Refresh
            </button>
          </div>
          {error && <div className="ag-agg-form-error" role="alert">{error}</div>}
          {notice && <div className="ag-agg-mobile-note" role="status">{notice}</div>}
          {access && <>
            {access.clients.length === 0 && <p>No computers have terminal access yet.</p>}
            {access.clients.map(client => (
              <div className="ag-agg-ssh-row" key={client.pubkey}>
                <div>
                  <strong>{client.name}</strong>
                  <p title={client.pubkey}>{client.pubkey.slice(0, 12)}…{client.pubkey.slice(-8)}
                    {client.pubkey === access.active && ' · Connected'}</p>
                </div>
                <div className="ag-agg-ssh-actions">
                  {client.pubkey === access.active && <button className="ag-agg-btn sm" disabled={busy}
                    onClick={() => void request({ action: 'disconnect', client: client.pubkey, challenge: access.challenge })}>End session</button>}
                  <button className="ag-agg-btn danger sm" disabled={busy}
                    onClick={() => confirm === client.pubkey
                      ? void request({ action: 'revoke', client: client.pubkey, challenge: access.challenge })
                      : setConfirm(client.pubkey)}>
                    {confirm === client.pubkey ? 'Confirm revocation' : 'Revoke'}
                  </button>
                </div>
              </div>
            ))}
            <div className="ag-agg-install-card">
              <strong>1. On the connecting computer</strong>
              <p>Run this command with Aggregate Host installed. It prints a five-minute code and saves the alias after approval.</p>
              <div className="ag-agg-ssh-row">
                <label className="ag-agg-field">
                  <span className="ag-agg-field-label">SSH alias</span>
                  <input className="ag-agg-input" value={alias} maxLength={63} autoCapitalize="off"
                    spellCheck={false} onChange={e => setAlias(e.target.value)} />
                </label>
                <button className="ag-agg-btn sm" disabled={!command} onClick={async () => {
                  if (!command) return
                  try { await navigator.clipboard.writeText(command); setCopied(command) }
                  catch { setError('Select the command below to copy it manually.') }
                }}>
                  {copied === command ? <Check size={14} /> : <Copy size={14} />}
                  {copied === command ? 'Copied' : 'Copy command'}
                </button>
              </div>
              {command ? <code>{command}</code> : <p>Start with a letter or number. Use letters, numbers, hyphens or underscores.</p>}
            </div>
            <form className="ag-agg-install-card" onSubmit={event => {
              event.preventDefault()
              if (!busy && name.trim() && /^[a-f0-9]{12}$/.test(code)) {
                void request({ action: 'approve', name: name.trim(), code, challenge: access.challenge })
              }
            }}>
              <strong>2. Approve from your Agnostr account</strong>
              <p>Enter the code from your own computer. Approval grants full terminal access as the user running Aggregate Host on <strong>{displayName}</strong>.</p>
              <div className="ag-agg-ssh-row">
                <label className="ag-agg-field">
                  <span className="ag-agg-field-label">Approval code</span>
                  <input className="ag-agg-input" value={code} autoComplete="off" autoCapitalize="off" spellCheck={false}
                    placeholder="12 characters" maxLength={18} disabled={busy}
                    onChange={e => setCode(e.target.value.trim().replace(/[\s-]/g, '').toLowerCase())} />
                </label>
                <label className="ag-agg-field">
                  <span className="ag-agg-field-label">Connecting computer</span>
                  <input className="ag-agg-input" value={name} maxLength={48} disabled={busy}
                    placeholder="My laptop" onChange={e => setName(e.target.value)} />
                </label>
              </div>
              <button className="ag-agg-btn primary" type="submit" disabled={busy || !name.trim() || !/^[a-f0-9]{12}$/.test(code)}>
                Approve SSH access
              </button>
            </form>
          </>}
        </div>
      </section>
    </div>, document.body
  )
}
