import { join } from 'node:path'
import type { PreviewTarget } from '../types.ts'

// PrintWindow asks this HWND's owner to render it. Never substitute a screen-rect
// copy: that would leak overlapping windows or the desktop on focus changes.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Text;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
public static class Capture {
  delegate bool Callback(IntPtr hwnd, IntPtr param);
  struct Rect { public int left, top, right, bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb, IntPtr param);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, int flags);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder name, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int n);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, int flags);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
  static string Target(IntPtr hwnd, out string title) {
    title = null;
    if (hwnd == IntPtr.Zero || hwnd == GetDesktopWindow() || hwnd == GetShellWindow() ||
        !IsWindowVisible(hwnd) || IsIconic(hwnd) || GetAncestor(hwnd, 2) != hwnd) return null;
    int cloaked; uint pid;
    if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return null;
    var s = new StringBuilder(512);
    if (GetClassName(hwnd, s, s.Capacity) == 0 || s.ToString() == "Progman" || s.ToString() == "WorkerW" || s.ToString().StartsWith("Shell_")) return null;
    if (GetWindowText(hwnd, s, s.Capacity) == 0 || GetWindowThreadProcessId(hwnd, out pid) == 0) return null;
    title = s.ToString().Replace('\r',' ').Replace('\n',' ');
    return pid + ":" + hwnd.ToInt64();
  }
  public static void Run(string selected) {
    SetProcessDPIAware();
    if (String.IsNullOrEmpty(selected)) {
      EnumWindows(delegate(IntPtr w, IntPtr arg) {
        string title; var id = Target(w, out title);
        if (id != null) Console.WriteLine(id + " " + title);
        return true;
      }, IntPtr.Zero);
      return;
    }
    var hwnd = new IntPtr(Int64.Parse(selected.Split(':')[1]));
    while (Console.ReadLine() == "capture") {
      string title; Rect r;
      if (Target(hwnd, out title) != selected || !GetWindowRect(hwnd, out r)) return;
      int w = r.right - r.left, h = r.bottom - r.top;
      if (w <= 0 || h <= 0 || (long)w*h > 40000000) return;
      using (var bitmap = new Bitmap(w, h, PixelFormat.Format24bppRgb))
      using (var stream = new MemoryStream()) {
        using (var g = Graphics.FromImage(bitmap)) {
          IntPtr dc = g.GetHdc();
          try { if (!PrintWindow(hwnd, dc, 2)) return; }
          finally { g.ReleaseHdc(dc); }
        }
        bitmap.Save(stream, ImageFormat.Jpeg);
        Console.WriteLine(Convert.ToBase64String(stream.GetBuffer(), 0, (int)stream.Length));
      }
    }
  }
}
'@
[Capture]::Run($env:TORQUE_WINDOW_ID)`

function powershell(selected: string) {
  return Bun.spawn(
    [
      join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      '-NoProfile',
      '-NonInteractive',
      '-NoLogo',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      env: { ...process.env, TORQUE_WINDOW_ID: selected },
    }
  )
}

export async function windowsList(): Promise<PreviewTarget[]> {
  const child = powershell('')
  const timer = setTimeout(() => child.kill(), 8000)
  try {
    const output = await new Response(child.stdout).text()
    if ((await child.exited) !== 0) throw new Error('Could not list application windows')
    return output.split(/\r?\n/).flatMap((line) => {
      const match = /^(\d+:\d+) (.+)$/.exec(line)
      return match ? [{ kind: 'window', value: match[1], label: match[2] }] : []
    })
  } finally {
    clearTimeout(timer)
  }
}

export function windowsCapture(selected: string, signal: AbortSignal) {
  const child = powershell(selected)
  const stop = () => child.kill()
  signal.addEventListener('abort', stop, { once: true })
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  async function capture() {
    const timeout = setTimeout(stop, 8000)
    try {
      child.stdin.write('capture\n')
      await child.stdin.flush()
      let line = ''
      while (!line.endsWith('\n')) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('The selected window is no longer capturable')
        line += decoder.decode(chunk.value)
      }
      return Buffer.from(line, 'base64')
    } finally {
      clearTimeout(timeout)
    }
  }
  async function close() {
    signal.removeEventListener('abort', stop)
    if (child.exitCode === null && child.signalCode === null) stop()
    await child.exited
  }
  return { capture, close }
}
