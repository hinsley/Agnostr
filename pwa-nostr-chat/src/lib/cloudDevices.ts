import type { AggregateHostDevice } from '../types/aggregate.ts'
import type { DeviceStorage } from './deviceStorage.ts'

export type CloudLocation = { id: string; name: string; localDisk: boolean; problem?: string }
export type Capacity = Pick<DeviceStorage, 'availableBytes' | 'capacityBytes'> & { usedBytes?: number }
type CloudDevice = { id: string; name: string; locations: CloudLocation[] }

function storageProblem(host: AggregateHostDevice) {
  if (!host.online) return 'Offline'
  if (host.capabilities.includes('cloud-disabled')) return 'Check Cloud Storage in the host tray'
  if (!host.capabilities.includes('cloud-v1')) return host.os === 'android' ? 'Screen sharing only' : 'Host update needed'
}

export function cloudDevices(hosts: readonly AggregateHostDevice[]): CloudDevice[] {
  const browser = { id: 'local', name: 'This device', localDisk: true }
  const local: CloudDevice = { id: 'local', name: browser.name, locations: [browser] }
  const devices = [local]
  for (const host of hosts) {
    if (!host.authorized) continue
    const name = host.customLabel || host.name
    const location = {
      id: host.hostPubkey, name, localDisk: host.isLocalMachine,
      problem: storageProblem(host),
    }
    if (host.isLocalMachine) {
      browser.name = 'This browser'
      local.locations.push(location)
    } else {
      devices.push({ id: host.hostPubkey, name, locations: [location] })
    }
  }
  if (local.locations.length === 2) {
    const host = local.locations[1]
    local.name = host.name
    host.name = 'Aggregate Host'
  }
  return devices
}

export function deviceCapacity(device: CloudDevice, stats: Record<string, Capacity | null>) {
  // Browser and host quotas may cover the same disk. Count only the larger available estimate.
  let best: Capacity | undefined
  for (const location of device.locations) {
    const stat = stats[location.id]
    if (!location.problem && stat && (!best || stat.availableBytes > best.availableBytes)) best = stat
  }
  return best
}
