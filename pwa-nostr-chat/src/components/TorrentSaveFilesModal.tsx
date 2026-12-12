import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, X } from 'lucide-react'
import { SMALL_TORRENT_BYTES } from '../lib/torrentFile.ts'
import type { TorrentEngine, TorrentShareRecord } from '../types/torrent.ts'
import { formatTorrentBytes, sanitizeTorrentFileName } from '../lib/torrentProtocol.ts'
import { useBackHandler } from '../hooks/useBackNavigation.ts'

export default function TorrentSaveFilesModal({ share, onPrepare, onClose }: {
  share?: TorrentShareRecord
  onPrepare: TorrentEngine['prepareLocalFile']
  onClose: () => void
}) {
  const [preparing, setPreparing] = useState<number | null>(null)
  const [ready, setReady] = useState<{ index: number; url: string } | null>(null)
  const [written, setWritten] = useState(0)
  const [saved, setSaved] = useState<number>()
  const active = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const readyUrl = useRef<string | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const open = Boolean(share?.hasLocalData)
  useBackHandler(open, onClose)
  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      active.current?.abort()
      generation.current += 1
      if (readyUrl.current) URL.revokeObjectURL(readyUrl.current)
      readyUrl.current = null
    }
  }, [open, onClose])

  if (!open || !share) return null
  const prepare = async (index: number) => {
    const attempt = ++generation.current
    const op = new AbortController()
    active.current = op
    setWritten(0)
    setSaved(undefined)
    setPreparing(index)
    try {
      const blob = await onPrepare(share.swarmId, index, op.signal, setWritten)
      if (!blob || attempt !== generation.current) return
      if (blob === 'saved') { setSaved(index); return }
      if (readyUrl.current) URL.revokeObjectURL(readyUrl.current)
      const url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'))
      readyUrl.current = url
      setReady({ index, url })
    } finally {
      if (attempt === generation.current) setPreparing(null)
    }
  }

  return createPortal(
    <div className="ag-torrent-download-modal-backdrop" onClick={onClose}>
      <div className="ag-torrent-download-modal" role="dialog" aria-modal="true" aria-labelledby="ag-torrent-save-title" onClick={(event) => event.stopPropagation()}>
        <div className="ag-torrent-download-modal-head">
          <span className="ag-torrent-download-modal-badge"><Download size={18} /></span>
          <div className="ag-torrent-download-modal-title-wrap">
            <h2 className="ag-torrent-download-modal-title" id="ag-torrent-save-title">Save P2P files</h2>
            <p className="ag-torrent-download-modal-subtitle">Keep this window open while saving.</p>
          </div>
          <button ref={closeRef} type="button" className="ag-torrent-download-modal-close" aria-label="Close save files" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <ul className="ag-torrent-file-list ag-torrent-save-list">
          {(share.files ?? [share]).map((file, index) => (
            <li key={index}>
              <span className="truncate" title={file.fileName}>
                {file.fileName} · {formatTorrentBytes(file.size)}
              </span>
              {preparing === index && <progress max={file.size} value={written} aria-label="Saving file" />}
              {ready?.index === index ? (
                <a className="ag-torrent-btn primary" href={ready.url} rel="noopener" download={sanitizeTorrentFileName(file.fileName)} aria-label={`Save ${file.fileName}`}>Save</a>
              ) : (
                <button className="ag-torrent-btn" type="button" disabled={preparing !== null} onClick={() => void prepare(index)} aria-label={`${file.size > SMALL_TORRENT_BYTES ? 'Save' : 'Prepare'} ${file.fileName}`}>
                  {preparing === index ? 'Saving…' : saved === index ? 'Saved' : file.size > SMALL_TORRENT_BYTES ? 'Save' : 'Prepare'}
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>,
    document.body,
  )
}
