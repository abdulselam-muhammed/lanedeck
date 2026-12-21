// The real platform parts of "Show terminal" (see server/focus.mjs): read the process list, focus a window. READ-ONLY toward
// processes. Every child is spawned with an argument array (never a shell), with a timeout; a missing tool means "not found".
//   Windows: PowerShell + CIM list the processes (command lines only for node / claude), user32 raises the window
//   macOS:   ps lists, lsof reads working folders, osascript activates the app by pid
//   Linux:   ps lists, /proc/<pid>/cwd reads working folders, wmctrl raises the window (when installed)
import fs from "node:fs";
import { bin, isWin, platform, runFile } from "./platform.mjs";

const PS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];

const WIN_LIST = `$w=@{}; Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $w[[int]$_.Id]=[string][int64]$_.MainWindowHandle }
Get-CimInstance Win32_Process | ForEach-Object {
  $n=$_.Name; $c=$null; if ($n -match '^(node|bun|claude)(\\.exe)?$') { $c=$_.CommandLine }
  $s=$null; if ($_.CreationDate) { $s=([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds() }
  [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=$n; cmd=$c; start=$s; win=$w[[int]$_.ProcessId] }
} | ConvertTo-Json -Compress`;

// Restore a minimised window, then raise it. Windows only lets the process that got the last input event take the foreground, and
// this PowerShell got none: a synthetic Alt tap (no character, no menu) gives it that right, and attaching to the foreground thread's
// input covers the rest. Success means the window really is in front afterwards (checked, one retry).
const winFocus = (hwnd) => `Add-Type -Namespace LD -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr h,int c); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h); [DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a,uint b,bool f); [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId(); [DllImport("user32.dll")] public static extern void keybd_event(byte k,byte s,uint f,System.UIntPtr e); [DllImport("user32.dll")] public static extern bool BringWindowToTop(System.IntPtr h); [DllImport("user32.dll")] public static extern void SwitchToThisWindow(System.IntPtr h,bool a);'
$h=[System.IntPtr][int64]${hwnd}
if ([LD.W]::IsIconic($h)) { [void][LD.W]::ShowWindowAsync($h,9) } else { [void][LD.W]::ShowWindowAsync($h,5) }
for ($i=0; $i -lt 2; $i++) {
  [LD.W]::keybd_event(0x12,0,0,[System.UIntPtr]::Zero); [LD.W]::keybd_event(0x12,0,2,[System.UIntPtr]::Zero)
  $p=0; $fg=[LD.W]::GetWindowThreadProcessId([LD.W]::GetForegroundWindow(),[ref]$p); $me=[LD.W]::GetCurrentThreadId()
  $a=$false; if ($fg -ne 0 -and $fg -ne $me) { $a=[LD.W]::AttachThreadInput($me,$fg,$true) }
  [void][LD.W]::BringWindowToTop($h); [void][LD.W]::SetForegroundWindow($h)
  if ($a) { [void][LD.W]::AttachThreadInput($me,$fg,$false) }
  Start-Sleep -Milliseconds 120
  if ([LD.W]::GetForegroundWindow() -eq $h) { exit 0 }
  [LD.W]::SwitchToThisWindow($h,$true); Start-Sleep -Milliseconds 120
  if ([LD.W]::GetForegroundWindow() -eq $h) { exit 0 }
}
exit 4`;

/** The PowerShell list's JSON -> processes. Exported for the test. */
export function parseWin(out) {
  const j = JSON.parse(out);
  return (Array.isArray(j) ? j : [j]).map((p) => ({ pid: p.pid, ppid: p.ppid, name: String(p.name || ""), cmd: p.cmd || null, start: p.start || null, win: p.win || null }));
}

/** "[[dd-]hh:]mm:ss" (ps etime) -> ms. */
export function etimeMs(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s).trim());
  return m ? (((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : null;
}

/** Rows of `ps -axo pid=,ppid=,etime=,comm=,args=` -> processes (the command line only for node / claude). Exported for the test. */
export function parsePs(out, now = Date.now()) {
  const rows = [];
  for (const line of String(out).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[4].split("/").pop();
    const e = etimeMs(m[3]);
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name, cmd: /^(node|bun|claude)$/i.test(name) ? m[5] : null, start: e == null ? null : now - e, win: null });
  }
  return rows;
}

const WMCTRL_ROW = /^(0x[0-9a-f]+)\s+\S+\s+(\d+)\s/i;

function unixPlatform(mac) {
  return {
    async procs() {
      const r = await runFile("ps", ["-axo", "pid=,ppid=,etime=,comm=,args="], { timeout: 6000 });
      if (r.missing || r.code !== 0) throw new Error("ps failed");
      const procs = parsePs(r.out);
      if (mac) {
        const w = await runFile("osascript", ["-e", 'tell application "System Events" to get unix id of every process whose background only is false'], { timeout: 6000 });
        const ids = new Set(w.out.split(/[,\s]+/).filter(Boolean).map(Number));
        for (const p of procs) if (ids.has(p.pid)) p.win = String(p.pid);
      } else {
        const w = await runFile("wmctrl", ["-lp"], { timeout: 4000 });
        const wins = new Map();
        for (const l of w.out.split("\n")) { const m = WMCTRL_ROW.exec(l); if (m && !wins.has(Number(m[2]))) wins.set(Number(m[2]), m[1]); }
        for (const p of procs) p.win = wins.get(p.pid) || null;
      }
      return procs;
    },
    async cwdOf(pid) {
      if (!mac) { try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return null; } }
      const r = await runFile("lsof", ["-a", "-d", "cwd", "-p", String(pid), "-Fn"], { timeout: 4000 });
      return /^n(.+)$/m.exec(r.out)?.[1] ?? null;
    },
    async focus(p) {
      if (mac) return (await runFile("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${Number(p.pid)}) to true`], { timeout: 6000 })).code === 0;
      return (await runFile("wmctrl", ["-ia", String(p.win)], { timeout: 4000 })).code === 0;
    },
  };
}

/** The platform of this machine for focusSession; null where nothing can be done. */
export function realFocusPlatform() {
  if (isWin()) {
    return {
      async procs() {
        const r = await runFile(bin.powershell(), [...PS, WIN_LIST], { timeout: 15000 });
        if (r.code !== 0) throw new Error("process list failed");
        return parseWin(r.out);
      },
      async focus(p) {
        if (!/^\d{1,19}$/.test(String(p.win))) return false;
        return (await runFile(bin.powershell(), [...PS, winFocus(p.win)], { timeout: 10000 })).code === 0;
      },
    };
  }
  const pl = platform();
  return pl === "darwin" || pl === "linux" ? unixPlatform(pl === "darwin") : null;
}
