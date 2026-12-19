import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Node's Windows mode bits don't represent read access. Create with a protected
// DACL from the outset; changing permissions after writing would expose bytes.
const acl = String.raw`
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$file = $env:TORQUE_ENV_PATH
if ($env:TORQUE_CREATE -eq 'yes') {
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $rights = [Security.AccessControl.FileSystemRights]::FullControl
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, $rights, 'Allow'))
  $stream = [IO.FileStream]::new($file, [IO.FileMode]::CreateNew, $rights, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
  $stream.Dispose()
} else {
  $acl = [IO.File]::GetAccessControl($file)
  $sid = [Security.Principal.SecurityIdentifier]
  if ($acl.GetOwner($sid).Value -ne $user.Value) { exit 1 }
  foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($user.Value,'S-1-5-18','S-1-5-32-544')) { exit 1 }
  }
}
`

export async function windowsAcl(path: string, create: boolean) {
  const root = process.env.SystemRoot
  if (!root) throw new Error('Windows security tools unavailable.')
  try {
    await promisify(execFile)(
      join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', acl],
      {
        windowsHide: true,
        timeout: 10_000,
        env: { SystemRoot: root, TORQUE_ENV_PATH: path, TORQUE_CREATE: create ? 'yes' : 'no' },
      }
    )
  } catch {
    throw new Error(
      'Cannot secure .env: require a Windows file owned by you with access limited to you, SYSTEM and Administrators.'
    )
  }
}
