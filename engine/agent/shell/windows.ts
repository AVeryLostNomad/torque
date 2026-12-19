import { dlopen } from 'bun:ffi'

// Torque ships a 64-bit engine. HANDLE is an integer, not a pointer in Bun's ABI.
const { symbols: win } = dlopen('kernel32.dll', {
  CreateJobObjectW: { args: ['ptr', 'ptr'], returns: 'u64' },
  SetInformationJobObject: { args: ['u64', 'u32', 'ptr', 'u32'], returns: 'i32' },
  OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' },
  AssignProcessToJobObject: { args: ['u64', 'u64'], returns: 'i32' },
  CloseHandle: { args: ['u64'], returns: 'i32' },
})

// PowerShell is still waiting for the first command on stdin. Fail closed if the
// host's own job policy disallows nested jobs. Unlike taskkill /T this also reaps
// descendants whose parent has already exited, even on engine termination.
export function contain(pid: number) {
  const job = win.CreateJobObjectW(null, null)
  if (!job) throw Error('Unable to create a Windows shell job.')
  const process = win.OpenProcess(0x101, 0, pid) // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  try {
    const limits = Buffer.alloc(144) // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, Win64
    limits.writeUInt32LE(0x2000, 16) // BasicLimitInformation.LimitFlags: KILL_ON_JOB_CLOSE
    if (!process || !win.SetInformationJobObject(job, 9, limits, limits.length) || !win.AssignProcessToJobObject(job, process)) {
      win.CloseHandle(job)
      throw Error('Windows could not contain the PowerShell process tree. No command ran.')
    }
    return () => win.CloseHandle(job)
  } finally {
    if (process) win.CloseHandle(process)
  }
}
