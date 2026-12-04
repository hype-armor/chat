import { createRoot } from 'react-dom/client'
import type { CoreClient } from '../core/client'
import { Backup } from '../ui/Backup'

const mode = new URLSearchParams(location.search).get('mode')
const trace: string[] = []
const syntheticKey = 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA'
Object.assign(window, { backupSetupTrace: () => [...trace] })
const core = {
  backupStatus: async () => {
    if (mode === 'unknown') throw new Error('unsupported')
    return { configured: mode !== 'off', snapshotRecorded: mode === 'snapshot' || mode === 'unconfirmed' }
  },
  backupSetupPending: async () => mode === 'resume' || mode === 'unconfirmed',
  setupBackup: async () => {
    trace.push('offer')
    return syntheticKey
  },
  confirmBackupSetup: async (key: string) => {
    if (key !== syntheticKey) throw new Error('Wrong key')
    trace.push('confirmed')
  },
  cancelBackupSetup: async () => { trace.push('cancelled') },
  resumeBackupSetup: async (key: string) => {
    if (key !== syntheticKey) throw new Error('Wrong key')
    trace.push('resumed')
  },
} as unknown as CoreClient
createRoot(document.getElementById('root')!).render(<Backup core={core} username="synthetic" />)
