export interface DeviceStorage {
  capacityBytes: number
  availableBytes: number
  measuredAt: number
}

export function sanitizeDeviceStorage(value: unknown): DeviceStorage | undefined {
  if (!value || typeof value !== 'object') return
  const { capacityBytes, availableBytes, measuredAt } = value as DeviceStorage
  if (!Number.isSafeInteger(capacityBytes) || capacityBytes <= 0 ||
      !Number.isSafeInteger(availableBytes) || availableBytes < 0 || availableBytes > capacityBytes ||
      !Number.isSafeInteger(measuredAt) || measuredAt <= 0 || measuredAt > Date.now() + 300_000) return
  return { capacityBytes, availableBytes, measuredAt }
}

let lastSample: DeviceStorage | undefined

export async function sampleDeviceStorage(force = false) {
  if (!force && lastSample && Date.now() - lastSample.measuredAt < 900_000) return lastSample
  try {
    const { usage, quota } = await navigator.storage.estimate()
    if (quota === undefined || usage === undefined) return
    lastSample = sanitizeDeviceStorage({
      capacityBytes: quota, availableBytes: Math.max(0, quota - usage), measuredAt: Date.now(),
    })
    return lastSample
  } catch { return undefined }
}
