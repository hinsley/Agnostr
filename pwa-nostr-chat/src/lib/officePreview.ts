import { Unzip, UnzipInflate } from 'fflate'

export type OfficeSection = { title: string; rows?: string[][]; paragraphs?: string[] }

// Extract only document text and cell values. Ignore macros, images, links and external relationships.
export async function officePreview(blob: Blob, type: 'docx' | 'xlsx' | 'pptx', signal: AbortSignal) {
  const wanted = type === 'docx' ? /^word\/document\.xml$/ :
    type === 'xlsx' ? /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/
  const documents = new Map<string, string>()
  const tooLarge = new Error('This document is too complex for an inline preview. Save it to view the original.')
  const invalid = new Error('Unable to preview this document. It may be damaged or password protected.')
  if (blob.size > 16 * 1024 * 1024) throw tooLarge
  let remaining = 8 * 1024 * 1024
  let count = 0
  const zip = new Unzip(file => {
    if (++count > 2048) throw tooLarge
    if (!wanted.test(file.name)) return
    if (documents.size >= 100 || (file.originalSize ?? 0) > remaining) throw tooLarge
    let text = ''
    const decoder = new TextDecoder('utf-8', { fatal: true })
    file.ondata = (error, data, final) => {
      if (error) throw invalid
      remaining -= data.byteLength
      if (remaining < 0) throw tooLarge
      text += decoder.decode(data, { stream: !final })
      if (final) documents.set(file.name, text)
    }
    file.start()
  })
  zip.register(UnzipInflate)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  for (let i = 0; i < bytes.length; i += 8192) {
    signal.throwIfAborted()
    zip.push(bytes.subarray(i, i + 8192), i + 8192 >= bytes.length)
  }
  const parse = (name: string) => {
    signal.throwIfAborted()
    const xml = documents.get(name)
    if (!xml || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw invalid
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    if (doc.getElementsByTagName('parsererror').length) throw invalid
    return doc
  }
  const elements = (node: Document | Element, tag: string) => Array.from(node.getElementsByTagNameNS('*', tag))
  const text = (node: Element) => elements(node, 't').map(run => run.textContent).join('')
  const strings = 'xl/sharedStrings.xml'
  const values = documents.has(strings) ? elements(parse(strings), 'si').map(text) : []
  const sections: OfficeSection[] = []
  let cells = 0
  const paths = [...documents.keys()].filter(n => n !== strings).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  for (const name of paths) {
    const doc = parse(name)
    const number = name.match(/\d+/)?.[0]
    if (type === 'xlsx') {
      const rows = elements(doc, 'row').map(row => {
        const result: string[] = []
        for (const cell of elements(row, 'c')) {
          const col = cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0]
          const pos = col ? Array.from(col).reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1 : result.length
          if (pos > 99) throw tooLarge
          while (result.length < pos) result.push('')
          const raw = elements(cell, 'v')[0]?.textContent ?? ''
          const t = cell.getAttribute('t')
          result[pos] = t === 's' ? values[Number(raw)] ?? '' : t === 'inlineStr' ? text(cell) : raw
        }
        cells += result.length
        if (cells > 10000) throw tooLarge
        return result
      })
      sections.push({ title: 'Sheet ' + number, rows })
    } else {
      const paragraphs = elements(doc, 'p').map(text).filter(Boolean)
      cells += paragraphs.length
      if (cells > 4000) throw tooLarge
      sections.push({ title: type === 'pptx' ? 'Slide ' + number : 'Document', paragraphs })
    }
  }
  if (!sections.length) throw invalid
  return sections
}
