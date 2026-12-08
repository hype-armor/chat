import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { CoreClient } from '../core/client'
import type { BackupView, LocalBackupKeyStatus } from '../core/protocol'
import { Backup } from '../ui/Backup'

const mode = new URLSearchParams(location.search).get('mode')
const trace: string[] = []
const syntheticKey = 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA'
const configuredLocally = mode === 'missing-key' || mode === 'key-read-failure' || mode === 'key-lost-later'
let status: LocalBackupKeyStatus = mode === 'missing-key' ? 'missing' : mode === 'key-read-failure' ? 'unknown' : 'available'
let publishStatus: (status: LocalBackupKeyStatus) => void
Object.assign(window, {
  backupSetupTrace: () => [...trace],
  observeBackupKeyLoss: () => { publishStatus(status = 'missing') },
  recoverBackupKeyRead: () => { status = 'available' },
})
const core = {
  backupStatus: async () => {
    if (mode === 'unknown') throw new Error('unsupported')
    return { configured: mode !== 'off', snapshotRecorded: mode === 'snapshot' || mode === 'unconfirmed' || configuredLocally }
  },
  backupSetupPending: async () => mode === 'resume' || mode === 'unconfirmed',
  refreshLocalBackupKeyStatus: async () => {
    publishStatus(status)
    if (status === 'unknown') throw new Error('Synthetic storage read failed')
  },
  backupNow: async () => {
    trace.push('manual-attempt')
    throw new Error('This device cannot back up because its local backup key is missing.')
  },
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
function Fixture() {
  const [backup, setBackup] = useState<BackupView | undefined>(configuredLocally ? { lastAt: 1700000000000 } : undefined)
  publishStatus = (localKeyStatus) => setBackup((current) => current && { ...current, localKeyStatus })
  return <Backup core={core} username="synthetic" backup={backup} />
}

createRoot(document.getElementById('root')!).render(<Fixture />)
