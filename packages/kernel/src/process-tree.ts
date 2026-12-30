import { execFile, type ChildProcess } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';

// POSIX callers launch detached so the child is a process group leader.
// Exit of that leader does not imply that descendants holding pipes exited.
export async function killProcessTree(child: ChildProcess) {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      function fallback(error: Error | null) {
        if (error && child.exitCode === null && child.signalCode === null && !child.kill()) {
          reject(error);
        } else resolve();
      }
      try {
        execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, fallback);
      } catch (error) {
        fallback(error as Error);
      }
    });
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
