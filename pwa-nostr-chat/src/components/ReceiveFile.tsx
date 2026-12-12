import { useEffect, useMemo, useRef, useState } from 'react'
import { CircleCheck, Download, Eye, LockKeyhole, ShieldAlert } from 'lucide-react'
import { isRiskyExecutableExtension } from '../lib/torrentProtocol.ts'
import { parseTorrentLink, type GuestTorrent } from '../lib/torrentLink.ts'
import { SMALL_TORRENT_BYTES } from '../lib/torrentFile.ts'
import { fileFormat, formatSize, previewLimit } from '../lib/previewFormat.ts'
import type { GuestDownload } from '../lib/receiveTorrent.ts'
import { FileGlyph, FilePreview } from './FilePreview.tsx'
import './receiveFile.css'

function Receiver({ file }: { file: GuestTorrent }) {
  const [progress, setProgress] = useState<{ stage: string; bytes: number }>()
  const [error, setError] = useState('')
  const [download, setDownload] = useState<GuestDownload & { url?: string }>()
  const [preview, setPreview] = useState(false)
  const active = useRef<AbortController | null>(null)
  const info = useMemo(() => ({ name: file.fileName, size: file.size, mime: file.mime }), [file])
  const { type } = fileFormat(info)
  const risky = isRiskyExecutableExtension(file.fileName)
  const canPreview = !risky && type !== 'other' && (type === 'video' || type === 'audio' || file.size <= previewLimit(type) * 1024 ** 2)

  useEffect(() => {
    const stop = () => {
      active.current?.abort()
      setProgress(undefined)
      if (download && !download.url) {
        download.dispose()
        setDownload(undefined)
        setPreview(false)
      }
    }
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      active.current?.abort()
      if (download?.url) URL.revokeObjectURL(download.url)
      download?.dispose()
    }
  }, [download])

  const start = async () => {
    if (active.current) return
    const op = new AbortController()
    active.current = op
    setError('')
    setProgress({ stage: 'Preparing secure connection', bytes: 0 })
    try {
      const { receiveTorrent } = await import('../lib/receiveTorrent.ts')
      const data = await receiveTorrent(file, op.signal, (stage, bytes) => {
        if (!op.signal.aborted) setProgress({ stage, bytes })
      })
      if (op.signal.aborted) { data.dispose(); return }
      const url = data.blob && URL.createObjectURL(data.blob.slice(0, data.blob.size, 'application/octet-stream'))
      setDownload({ ...data, url })
    } catch (err) {
      if (!op.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to receive file.')
    } finally {
      if (active.current === op) { active.current = null; setProgress(undefined) }
    }
  }

  const save = async () => {
    if (!download || active.current) return
    const op = new AbortController()
    active.current = op
    setPreview(false)
    setError('')
    setProgress({ stage: 'Saving file', bytes: 0 })
    try {
      await download.save(op.signal, bytes => {
        if (!op.signal.aborted) setProgress({ stage: 'Saving file', bytes })
      })
    } catch (err) {
      if (!op.signal.aborted && !(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : 'Unable to save file.')
      }
    } finally {
      if (active.current === op) { active.current = null; setProgress(undefined) }
    }
  }

  return <div className={'ar-card' + (preview ? ' has-preview' : '')}>
    <div className="ar-title"><FileGlyph type={type} />
      <div><h1 dir="auto">{file.fileName}</h1><span>{formatSize(file.size)} · Encrypted torrent</span></div>
    </div>
    {risky && <p className="ar-risk"><ShieldAlert size={18} />This file may run code. Only open it if you trust the sender and expected this file.</p>}
    {download && !progress ? <>
      <p className="ar-verified"><CircleCheck size={17} />Received and verified</p>
      {preview && <div className="ar-preview"><FilePreview file={info} guest={download} /></div>}
      <div className="ar-actions">
        {canPreview && <button onClick={() => setPreview(!preview)}><Eye size={17} />{preview ? 'Close preview' : 'Preview'}</button>}
        {download.url ? <a className="ar-primary" href={download.url} download={file.fileName} rel="noopener"><Download size={17} />Save file</a> :
          <button className="ar-primary" onClick={() => void save()}><Download size={17} />Save file</button>}
      </div>
      {error && <p role="alert" className="ar-risk">{error}</p>}
      <small>Save before closing this tab. This browser won’t seed the file.</small>
    </> : progress ? <>
      <div className="ar-progress" role="status">
        <p>{progress.stage}</p>
        <progress max={file.size} value={progress.bytes} />
        <small>{formatSize(progress.bytes)} of {formatSize(file.size)}</small>
      </div>
      <div className="ar-actions"><button onClick={() => active.current?.abort()}>Cancel</button></div>
    </> : <>
      <p>{file.pickupHost ? 'The sender or their Aggregate Host must be online.' : 'The sender’s device must be online.'} Keep this tab open until the transfer finishes.</p>
      {file.size > SMALL_TORRENT_BYTES && <small>Allow {formatSize(file.size)} of temporary storage for encrypted pieces, plus room for the saved file.</small>}
      {error && <p role="alert" className="ar-risk">{error}</p>}
      <div className="ar-actions"><button className="ar-primary" onClick={() => void start()}><Download size={18} />{error ? 'Try again' : 'Receive file'}</button></div>
      <small>Anyone with the link can download without an account. A direct connection may reveal your IP address to the sender.</small>
    </>}
    <details><summary>Transfer details</summary>
      <small>Sender public key</small><code>{file.senderPubkey}</code>
      <small>SHA-256</small><code>{file.plaintextSha256}</code>
    </details>
  </div>
}

export default function ReceiveFile() {
  const [hash, setHash] = useState(window.location.hash)
  useEffect(() => {
    const update = () => setHash(window.location.hash)
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  const file = parseTorrentLink(hash)
  return <main className="ar-receive">
    <div className="ar-brand"><img src="/icon.svg" width="32" height="32" alt="" />Agnostr</div>
    {file ? <Receiver key={hash} file={file} /> : <div className="ar-card">
      <h1>Incomplete or invalid link</h1><p>Ask the sender for the full link, including everything after the #.</p>
    </div>}
    <div className="ar-note"><LockKeyhole size={15} />End-to-end encrypted</div>
  </main>
}
