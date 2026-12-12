import type { NotificationSettings, PendingNotificationAction } from '../types/notifications.ts'
import type { ServerSummary } from '../types/servers.ts'
import { normalizePushIdentifier } from './pushDisplay.ts'

interface DisplaySettings {
  showPreviews: boolean
  dmPreviews: boolean
  enabled: boolean
  calls: boolean
  trusted: string[]
  blocked: string[]
  strict: boolean
  sound: boolean
  ringtone: boolean
  vibration: boolean
  groups: { id: string; groupId?: string; name: string; channels: { id: string; name: string }[] }[]
}

// The worker cannot read localStorage. Save only the settings and labels it uses.
export function displaySettings(
  settings: NotificationSettings, servers: ServerSummary[],
  blocked: Set<string>, trusted: Set<string>, strict: boolean,
): DisplaySettings {
  const enabled = settings.enabled && settings.backgroundPushEnabled
  const showPreviews = enabled && settings.showPreviews
  return {
    showPreviews,
    enabled,
    calls: settings.dmCallRinging,
    blocked: enabled ? [...blocked] : [],
    trusted: enabled && (strict || settings.dmCallRinging) ? [...trusted] : [],
    strict,
    dmPreviews: showPreviews && settings.dms && settings.showDmPreviews,
    sound: settings.enabled && settings.soundEnabled,
    ringtone: settings.enabled && settings.dmCallRinging && settings.ringtoneEnabled,
    vibration: settings.enabled && settings.vibrationEnabled,
    groups: showPreviews ? servers.slice(0, 250).map(server => ({
      id: server.id,
      groupId: server.groupId || undefined,
      name: server.name.slice(0, 80),
      channels: server.channels.slice(0, 100).map(c => ({ id: c.id, name: c.name.slice(0, 64) })),
    })) : [],
  }
}

// A blocked or unavailable database must not prevent notification display or navigation.
function access<T>(mode: IDBTransactionMode, start: (store: IDBObjectStore, set: (value: T) => void) => void) {
  return new Promise<T | undefined>(resolve => {
    if (typeof indexedDB === 'undefined') return resolve(undefined)
    let transaction: IDBTransaction | undefined
    let done = false
    let value: T | undefined
    const finish = (result?: T) => {
      done = true
      clearTimeout(timeout)
      resolve(result)
    }
    const timeout = setTimeout(() => {
      finish()
      try { transaction?.abort() } catch { /* Already committed. */ }
    }, mode === 'readonly' ? 300 : 1500)
    try {
      const request = indexedDB.open('agnostr-notifications', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('state')
      request.onerror = () => finish()
      request.onsuccess = () => {
        const db = request.result
        try {
          if (done) return
          transaction = db.transaction('state', mode)
          transaction.onabort = () => finish()
          transaction.oncomplete = () => finish(value)
          start(transaction.objectStore('state'), result => { value = result })
        } catch {
          finish()
        } finally {
          db.close()
        }
      }
    } catch {
      finish()
    }
  })
}

export function saveDisplaySettings(pubkey: string, settings?: DisplaySettings) {
  const id = normalizePushIdentifier(pubkey)
  if (!id) return
  return access('readwrite', store => {
    if (settings) store.put(settings, id)
    else store.delete(id)
  })
}

export function readDisplaySettings(pubkey?: string) {
  const id = normalizePushIdentifier(pubkey)
  if (!id) return
  return access<DisplaySettings>('readonly', (store, set) => {
    const get = store.get(id)
    get.onsuccess = () => set(get.result)
  })
}

// A URL can open a conversation. Answering or reading specific mail requires a recent click.
export function savePrivateAction(action: PendingNotificationAction) {
  if (!globalThis.crypto?.randomUUID) return
  const token = crypto.randomUUID()
  return access<string>('readwrite', (store, set) => {
    store.put({ token, action }, 'click')
    set(token)
  })
}

export function takePrivateAction(token: string) {
  return access<PendingNotificationAction>('readwrite', (store, set) => {
    const get = store.get('click')
    get.onsuccess = () => {
      if (!get.result || get.result.token !== token) return
      store.delete('click')
      const action: PendingNotificationAction = get.result.action
      const age = Date.now() - action.receivedAt
      if (age >= 0 && age <= (action.payload.category === 'agmail' ? 30_000 : 18_000)) set(action)
    }
  })
}
