import type { CloudEntry, PersonalVault } from './cloudVault.ts'
import { fileFormat } from './previewFormat.ts'

export async function readCloudBlob(vault: PersonalVault, entry: CloudEntry, signal: AbortSignal,
  progress?: (done: number, total: number) => void) {
  const parts: Blob[] = []
  for await (const part of vault.download(entry, progress, signal)) {
    signal.throwIfAborted()
    parts.push(new Blob([part]))
  }
  signal.throwIfAborted()
  return new Blob(parts, { type: fileFormat(entry).mime })
}
