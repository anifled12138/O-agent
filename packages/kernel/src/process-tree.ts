import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { setImmediate } from 'node:timers/promises';

// POSIX callers launch detached so the child is a process group leader.
// Exit of that leader does not imply that descendants holding pipes exited.
export async function killProcessTree(child: ChildProcess, startedAt?: number) {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    // taskkill snapshots the tree before stopping its root. A child created
    // between those operations can inherit the pipes and prevent close forever.
    const exec = promisify(execFile);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        await exec('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true });
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) throw error;
      }
    }
    await setImmediate();
    if (startedAt !== undefined && (child.stdout?.readable || child.stderr?.readable)) {
      // Restrict the second pass to direct descendants of this launch.
      // Never target the old PID after it is released.
      const end = Date.now();
      const script = [
        "$ErrorActionPreference = 'Stop'",
        `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object {`,
        '  $born = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()',
        `  if ($born -ge ${startedAt} -and $born -le ${end}) {`,
        '    taskkill.exe /PID $_.ProcessId /T /F',
        "    if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue)) { throw 'Tree termination failed' }",
        '  }',
        '}',
      ].join('\n');
      await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    }
    return;
  }
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return;
    }
    // Yield to the OS for signal delivery before checking the entire group again.
    if (signal === 'SIGTERM') await setImmediate();
  }
}
