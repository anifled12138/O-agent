#!/usr/bin/env node
/**
 * 2-Second Local Hot-Push: copies freshly built server/web/packages runtime into
 * `%APPDATA%\@harness\desktop\runtime-bundles\` and triggers the running Desktop O-Agent
 * to hot-swap its backend + refresh window with ZERO NSIS reinstall and ZERO user clicks!
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import updater from '../update.cjs';

const desktopDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');

function getDesktopUserDataDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, '@harness', 'desktop');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', '@harness', 'desktop');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, '@harness', 'desktop');
}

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
    if (!existsSync(pkgFile)) throw Error('Missing dependency ' + dep);
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    for (const sub of Object.keys(pkg.dependencies || {})) {
      if (!seen.has(sub)) queue.push(sub);
    }
  }
  return Array.from(seen).sort();
}

const serverDist = path.join(repoRoot, 'apps', 'server', 'dist');
const webDist = path.join(repoRoot, 'apps', 'web', 'dist');
if (!existsSync(path.join(serverDist, 'index.js')) || !existsSync(path.join(webDist, 'index.html'))) {
  throw new Error('Missing dist outputs. Run `npm run build` first.');
}

const desktopPkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
const versionTag = `${desktopPkg.version}-local.${commit}.${Date.now().toString(36)}`;

const userDataDir = getDesktopUserDataDir();
const bundlesRoot = path.join(userDataDir, 'runtime-bundles');
const targetDir = path.join(bundlesRoot, versionTag);
mkdirSync(targetDir, { recursive: true });

// Copy server, web, @harness/* packages, and runtime node_modules
cpSync(serverDist, path.join(targetDir, 'apps', 'server', 'dist'), { recursive: true });
cpSync(path.join(repoRoot, 'apps', 'server', 'package.json'), path.join(targetDir, 'apps', 'server', 'package.json'));
cpSync(webDist, path.join(targetDir, 'apps', 'web', 'dist'), { recursive: true });

const packagesDir = path.join(repoRoot, 'packages');
for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const pkgSrc = path.join(packagesDir, entry.name);
  const pkgJson = path.join(pkgSrc, 'package.json');
  const pkgDist = path.join(pkgSrc, 'dist');
  if (!existsSync(pkgJson) || !existsSync(pkgDist)) continue;
  const dst = path.join(targetDir, 'node_modules', '@harness', entry.name);
  mkdirSync(dst, { recursive: true });
  cpSync(pkgJson, path.join(dst, 'package.json'));
  cpSync(pkgDist, path.join(dst, 'dist'), { recursive: true });
}

for (const dep of resolveTransitiveRuntimeDeps()) {
  const src = path.join(repoRoot, 'node_modules', dep);
  const dst = path.join(targetDir, 'node_modules', dep);
  mkdirSync(path.dirname(dst), { recursive: true });
  // Keep local bundles usable after a worktree junction or its target disappears.
  cpSync(src, dst, { recursive: true, dereference: true });
}

writeFileSync(path.join(targetDir, 'BUILD-INFO'), `source_commit=${commit}\n`);

// Atomically flip active-runtime.json keeping previous pointer for automatic rollback
const prev = updater.readActiveRuntimePointer(userDataDir);
const pointerPayload = {
  version: versionTag,
  runtimeDir: targetDir,
  commit,
  previousVersion: prev?.version || desktopPkg.version,
  previousRuntimeDir: prev?.runtimeDir || null,
  updatedAt: new Date().toISOString(),
};
await updater.writeActiveRuntimePointer(userDataDir, pointerPayload);

// Signal running Desktop Electron main process to hot-swap immediately
const triggerPath = path.join(userDataDir, 'hot-reload-trigger.json');
// The watcher may consume the trigger immediately after rename.
const tmpTrigger = `${triggerPath}.${process.pid}.tmp`;
writeFileSync(tmpTrigger, JSON.stringify({ version: versionTag, runtimeDir: targetDir, at: Date.now() }), 'utf8');
renameSync(tmpTrigger, triggerPath);

console.log(`[hot-push] Staged ${versionTag} -> ${targetDir}`);
console.log('[hot-push] Requested desktop hot-reload. Activation has not been verified.');
