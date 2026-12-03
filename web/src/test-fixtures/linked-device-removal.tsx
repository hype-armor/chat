import { createRoot } from 'react-dom/client'
import type { CoreClient } from '../core/client'
import type { DeviceInfo } from '../core/protocol'
import { Devices } from '../ui/Devices'
import '../styles.css'

// No real worker, account, network API, or stored device data.
let devices: DeviceInfo[] = []
let finishRemoval: (() => void) | undefined
const calls: string[] = []
const core = {
  devices: async () => [...devices],
  removeDevice: async (id: string) => {
    calls.push(id)
    await new Promise<void>((resolve) => { finishRemoval = resolve })
    devices = devices.filter((device) => device.id !== id)
  },
} as unknown as CoreClient

Object.assign(window, { linkedDeviceFixture: {
  setDevices: (items: DeviceInfo[]) => { devices = items },
  calls: () => [...calls],
  finishRemoval: () => finishRemoval?.(),
} })
createRoot(document.getElementById('root')!).render(<Devices core={core} />)
