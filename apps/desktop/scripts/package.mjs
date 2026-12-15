import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const desktopDir = path.resolve(import.meta.dirname, '..');

// 1. Generate icons
execFileSync(process.execPath, [path.join(desktopDir, 'scripts', 'gen-icon.mjs')], {
  stdio: 'inherit',
  cwd: desktopDir,
});

// 2. Find cached electron zip locally so packaging is instant & 100% offline
function findCachedElectronZip() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cacheRoot = path.join(localAppData, 'electron', 'Cache');
  if (!existsSync(cacheRoot)) return null;

  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    const full = path.join(cacheRoot, entry.name);
    if (entry.isFile() && /^electron-v44\.3\.0-win32-x64\.zip$/i.test(entry.name)) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = path.join(full, 'electron-v44.3.0-win32-x64.zip');
      if (existsSync(nested)) return nested;
    }
  }
  return null;
}

const args = ['electron-builder', '--win', '--x64', '--dir'];
const cachedZip = findCachedElectronZip();
if (cachedZip) {
  console.log('[package] Using cached Electron zip (offline):', cachedZip);
  args.push(`--config.electronDist=${path.dirname(cachedZip)}`);
}

const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const res = spawnSync(npxCmd, args, {
  cwd: desktopDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(res.status ?? 1);
