import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { CoreClient } from '../core/client'
import { Backup } from '../ui/Backup'
import '../styles.css'

// Record synthetic worker requests. No worker, account, key, or backup is created.
let requests = 0
let settle: ((succeeded: boolean) => void) | undefined
Object.assign(window, { backupDisableFixture: {
  calls: () => requests,
  settle: (succeeded: boolean) => settle?.(succeeded),
} })

function Fixture() {
  const [backup, setBackup] = useState<{ lastAt: number } | undefined>({ lastAt: Date.UTC(2026, 10, 3) })
  const configured = useRef(true)
  const core = {
    backupStatus: async () => ({ configured: configured.current, snapshotRecorded: configured.current }),
    backupSetupPending: async () => false,
    turnOffBackup: async () => {
      requests++
      const succeeded = await new Promise<boolean>((resolve) => { settle = resolve })
      if (!succeeded) throw new Error('Backup could not be turned off.')
      configured.current = false
      setBackup(undefined)
    },
  } as unknown as CoreClient
  return <Backup core={core} backup={backup} username="fixture" />
}

createRoot(document.getElementById('root')!).render(<Fixture />)
