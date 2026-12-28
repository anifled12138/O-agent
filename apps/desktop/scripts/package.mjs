import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const desktopDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const unpackedDir = path.join(repoRoot, 'release', 'desktop', 'win-unpacked');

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

// 3. Resolve full transitive runtime npm dependencies of apps/server + packages/*
function resolveTransitiveRuntimeDeps() {
  const seen = new Set();
  const queue = [];
  const workspaces = [
    path.join(repoRoot, 'apps', 'server'),
    ...readdirSync(path.join(repoRoot, 'packages')).map((p) => path.join(repoRoot, 'packages', p)),
  ];
  for (const dir of workspaces) {
    const pkgFile = path.join(dir, 'package.json');
    if (!existsSync(pkgFile)) continue;
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    for (const dep of Object.keys(pkg.dependencies || {})) {
      if (!dep.startsWith('@harness/')) queue.push(dep);
    }
  }
  while (queue.length > 0) {
    const dep = queue.shift();
    if (seen.has(dep)) continue;
    seen.add(dep);
    const pkgFile = path.join(repoRoot, 'node_modules', dep, 'package.json');
    if (!existsSync(pkgFile)) continue;
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    for (const sub of Object.keys(pkg.dependencies || {})) {
      if (!seen.has(sub)) queue.push(sub);
    }
  }
  return Array.from(seen).sort();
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
if ((res.status ?? 1) !== 0) {
  process.exit(res.status ?? 1);
}

// 4. Sync any missing transitive runtime dependencies into packaged runtime/node_modules
const runtimeNodeModules = path.join(unpackedDir, 'resources', 'runtime', 'node_modules');
const runtimeDeps = resolveTransitiveRuntimeDeps();
for (const dep of runtimeDeps) {
  const src = path.join(repoRoot, 'node_modules', dep);
  const dst = path.join(runtimeNodeModules, dep);
  if (existsSync(src) && !existsSync(dst)) {
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
    console.log('[package] Synced extra runtime dep:', dep);
  }
}

// 5. Post-package smoke check: verify bundled O-Agent.exe can load HarnessServerApp with ELECTRON_RUN_AS_NODE=1
const exePath = path.join(unpackedDir, 'O-Agent.exe');
const appModuleUrl = pathToFileURL(
  path.join(unpackedDir, 'resources', 'runtime', 'apps', 'server', 'dist', 'app.js'),
).href;
const smoke = spawnSync(
  exePath,
  ['--no-warnings', '-e', `import(${JSON.stringify(appModuleUrl)}).then((m)=>{ if(!m.HarnessServerApp) process.exit(2); console.log('[package] Smoke check OK: HarnessServerApp loaded'); })`],
  {
    cwd: path.join(unpackedDir, 'resources', 'runtime'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
  },
);
if ((smoke.status ?? 1) !== 0) {
  console.error('[package] Post-package smoke check FAILED!');
  process.exit(smoke.status ?? 1);
}
console.log('[package] Windows desktop bundle ready:', exePath);
