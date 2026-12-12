import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Clock3, Send, X } from 'lucide-react'
import { useBackHandler } from '../hooks/useBackNavigation'
import { chatRetries } from '../lib/chatDelivery'
import { chatOutbox, outboxRowId, type OutboxJob } from '../lib/chatOutbox'
import './OutboxPanel.css'

function localDate(ms: number): string {
  const date = new Date(ms)
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function timeLabel(ms: number) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function QueueItem({ job }: { job: OutboxJob }) {
  const sending = chatOutbox.isSending(job)
  const future = job.scheduledAt && job.scheduledAt > Date.now() ? job.scheduledAt : undefined
  const status = sending ? 'Sending…' : future ? timeLabel(future) : job.paused ? 'Paused'
    : !navigator.onLine ? 'Waiting for connection'
    : job.retryAt ? 'Retry ' + timeLabel(job.retryAt) : 'Queued'
  return (
    <li>
      <strong>{job.label}</strong>
      <span>{job.body || (job.imageAttachment ? 'Photo' : job.voiceAttachment ? 'Voice memo' : 'File share')}</span>
      <small>{status}{!sending && job.error ? ' · ' + job.error : ''}</small>
      <div className="ag-outbox-actions">
        {!sending && (
          <button type="button" onClick={() => void chatOutbox.retry(job.id)}>
            {future ? 'Send now' : 'Retry'}
          </button>
        )}
        <button type="button" onClick={() => chatRetries.discard(outboxRowId(job))}>
          {job.wire ? 'Stop retries' : 'Cancel'}
        </button>
      </div>
    </li>
  )
}

export function OutboxPanel({ canSchedule, onSchedule }: {
  canSchedule: boolean
  onSchedule: (when: number) => void
}) {
  const jobs = useSyncExternalStore(chatOutbox.subscribe, chatOutbox.getSnapshot)
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState('')
  useBackHandler(open, () => setOpen(false))
  useEffect(() => {
    const el = dialog.current
    if (!el || !open) return
    el.showModal()
    return () => el.close()
  }, [open])
  return (
    <>
      <button
        type="button" className="ag-composer-icon-btn ag-outbox-btn"
        aria-label="Outbox and schedule" title="Outbox and schedule"
        onClick={() => { setDate(localDate(Date.now() + 3_600_000)); setOpen(true) }}
      >
        <Clock3 size={17} />
        {jobs.length > 0 && <span>{jobs.length}</span>}
      </button>
      {open && createPortal(
        <dialog className="ag-outbox" ref={dialog} data-no-swipe="true" aria-label="Outbox"
          onCancel={() => setOpen(false)} onClick={(e) => { if (e.target === e.currentTarget) setOpen(false) }}>
          <section>
            <header>
              <strong>Outbox</strong>
              <button type="button" aria-label="Close outbox" onClick={() => setOpen(false)}><X size={18} /></button>
            </header>
            <p>Messages stay encrypted on this device. Keep the app open to send on time. If it’s closed or offline, sending resumes when you return.</p>
            {canSchedule ? (
              <form onSubmit={e => {
                e.preventDefault()
                e.stopPropagation()
                const when = new Date(date).getTime()
                if (when > Date.now()) {
                  setOpen(false)
                  onSchedule(when)
                }
              }}>
                <label htmlFor="ag-send-time">Schedule current message</label>
                <div className="ag-outbox-actions">
                  <input type="datetime-local" id="ag-send-time" value={date} required
                    min={localDate(Date.now() + 60_000)} onChange={e => setDate(e.target.value)} />
                  <button type="submit" disabled={!(new Date(date).getTime() > Date.now())}>
                    <Send size={14} /> Schedule
                  </button>
                </div>
              </form>
            ) : <p>Type a text message in the chat to schedule it here.</p>}
            {jobs.length ? (
              <ul>{jobs.map(job => <QueueItem key={job.id} job={job} />)}</ul>
            ) : <p>No messages waiting.</p>}
            {jobs.some(job => job.wire) && <small>Stopping retries won’t recall a message a relay already received.</small>}
          </section>
        </dialog>, document.body
      )}
    </>
  )
}
