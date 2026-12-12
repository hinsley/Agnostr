import { readCloudBlob } from '../lib/cloudBlob.ts'
import { lazy, Suspense, useEffect, useState } from 'react'
import { AudioLines, Database, Image, Play } from 'lucide-react'
import type { CloudEntry, PersonalVault } from '../lib/cloudVault.ts'
import { fileFormat, previewLimit, type FileType } from '../lib/previewFormat.ts'
import { streamCloudMedia } from '../lib/streamCloudMedia.ts'
import type { GuestDownload } from '../lib/receiveTorrent.ts'
import type { OfficeSection } from '../lib/officePreview.ts'
import './filePreview.css'

const PdfPreview = lazy(() => import('./PdfPreview.tsx').catch(() => ({
  default: () => <p role="alert">This browser could not load the PDF reader. Save the file to view it.</p>,
})))
const glyphs: Partial<Record<FileType, typeof Image>> = { image: Image, video: Play, audio: AudioLines, history: Database }
const labels: Partial<Record<FileType, string>> = { text: 'TXT', pdf: 'PDF', xlsx: 'XLS', docx: 'DOC', pptx: 'PPT' }

export function FileGlyph({ type }: { type: FileType }) {
  const Icon = glyphs[type]
  return <span className={'ac-glyph is-' + type} aria-hidden="true">
    {Icon ? <Icon size="56%" strokeWidth={2} fill={type === 'video' ? 'currentColor' : 'none'} /> :
      type === 'folder' ? <span className="ac-folder" /> :
        <span className="ac-paper">{labels[type]}</span>}
  </span>
}

type Source = { vault: PersonalVault; file: CloudEntry; guest?: never } |
  { vault?: never; file: { name: string; mime?: string; size: number }; guest: GuestDownload }

export function FilePreview({ vault, file, guest }: Source) {
  const { type, mime } = fileFormat(file)
  const [url, setUrl] = useState('')
  const [document, setDocument] = useState<Blob>()
  const [text, setText] = useState<string>()
  const [sections, setSections] = useState<OfficeSection[]>()
  const [error, setError] = useState('')
  const [progress, setProgress] = useState(0)
  const [fallback, setFallback] = useState(false)
  const [zoom, setZoom] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let objectUrl = ''
    const open = async () => {
      if (type === 'other' || type === 'history' || !file.size) return
      if (vault && !fallback && (type === 'audio' || type === 'video') && navigator.serviceWorker?.controller && typeof crypto.randomUUID === 'function') {
        setUrl(streamCloudMedia(vault, file, mime, signal))
        return
      }
      const limit = previewLimit(type)
      if (!(guest && (type === 'audio' || type === 'video')) && file.size > limit * 1024 ** 2) throw new Error('Preview limit on this device is ' + limit + ' MiB. Save the original to open it.')
      const data = guest ? await guest.preview(mime, signal) : await readCloudBlob(vault, file, signal, (n, total) => setProgress(n / total))
      signal.throwIfAborted()
      if (typeof data === 'string') setUrl(data)
      else if (type === 'pdf') setDocument(data)
      else if (type === 'text') {
        const value = await data.text()
        if (!signal.aborted) setText(value)
      } else if (type === 'docx' || type === 'xlsx' || type === 'pptx') {
        const { officePreview } = await import('../lib/officePreview.ts')
        const parts = await officePreview(data, type, signal)
        if (!signal.aborted) setSections(parts)
      } else {
        objectUrl = URL.createObjectURL(data)
        setUrl(objectUrl)
      }
    }
    void open().catch(err => { if (!signal.aborted) setError(err instanceof Error ? err.message : 'Unable to preview this file.') })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [guest, file, vault, fallback, type, mime])

  const failed = () => {
    if (vault && url.startsWith('/') && !fallback) { setUrl(''); setFallback(true) }
    else setError('This format or codec cannot be displayed here. Save the original to open it.')
  }
  if (error || type === 'other' || type === 'history' || !file.size) return <div className="ac-unavailable">
    <FileGlyph type={type} /><p>{error || (type === 'history' ? 'A private snapshot of your cached chats. Restore merges missing messages.' :
      !file.size ? 'This file is empty.' : 'No inline preview for this format. Save the file to open it.')}</p>
  </div>
  return <div className="ac-preview">
    {url && type === 'image' ? <button className={'ac-image' + (zoom ? ' is-zoom' : '')} aria-label={zoom ? 'Fit image' : 'Zoom image'} onClick={() => setZoom(!zoom)}>
      <img alt={file.name} src={url} onError={failed} />
    </button> : url && type === 'video' ? <video controls playsInline preload="metadata" src={url} onError={failed} /> :
    url && type === 'audio' ? <div className="ac-audio"><FileGlyph type="audio" /><strong>{file.name}</strong><audio controls preload="metadata" src={url} onError={failed} /></div> :
    text !== undefined ? <pre>{text}</pre> :
    document ? <Suspense fallback={<p>Loading PDF reader…</p>}><PdfPreview blob={document} /></Suspense> :
    sections ? <div className="ac-office">
      <small>Text preview · Formatting and images omitted</small>
      {sections.map((part, i) => <section key={i}><h3>{part.title}</h3>
        {part.rows ? <table><tbody>{part.rows.map((row, j) => <tr key={j}>{row.map((value, k) => <td key={k}>{value}</td>)}</tr>)}</tbody></table>
          : part.paragraphs?.map((value, j) => <p key={j}>{value}</p>)}
      </section>)}
    </div> : <div className="ac-preview-load" role="status">Opening file…<progress value={progress || undefined} max={1} /></div>}
  </div>
}
