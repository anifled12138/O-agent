import { createHash } from 'node:crypto';
import { writeFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const desktopDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const unpackedDir = path.join(repoRoot, 'release', 'desktop', 'win-unpacked');

const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
const electronZip = 'electron-v' + pkg.devDependencies.electron + '-win32-x64.zip';
// Use only an archive matching the installed Electron package checksum.
function findCachedElectronZip() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cacheRoot = path.join(localAppData, 'electron', 'Cache');
  if (!existsSync(cacheRoot)) return null;

  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    const full = path.join(cacheRoot, entry.name);
    if (entry.isFile() && entry.name === electronZip) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = path.join(full, electronZip);
      if (existsSync(nested)) return nested;
    }
  }
  return null;
}

// Resolve full transitive runtime npm dependencies of apps/server + packages/*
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

const cli = createRequire(import.meta.url).resolve('electron-builder/cli.js');
const output = path.dirname(unpackedDir);
function build(...targets) {
  execFileSync(process.execPath, [cli, '--win', ...targets, '--x64', '--publish', 'never'], {
    cwd: desktopDir,
    stdio: 'inherit',
  });
}
const args = ['dir'];
const cachedZip = findCachedElectronZip();
if (cachedZip) {
  const expected = JSON.parse(readFileSync(path.join(repoRoot, 'node_modules/electron/checksums.json'), 'utf8'))[
    electronZip
  ];
  if (createHash('sha256').update(readFileSync(cachedZip)).digest('hex') !== expected)
    throw Error('Cached Electron checksum mismatch');
  console.log('[package] Using cached Electron zip (offline):', cachedZip);
  args.push(`--config.electronDist=${path.dirname(cachedZip)}`);
}

build(...args);

// Sync any missing transitive runtime dependencies into packaged runtime/node_modules
const runtimeNodeModules = path.join(unpackedDir, 'resources', 'runtime', 'node_modules');
const runtimeDeps = resolveTransitiveRuntimeDeps();
for (const dep of runtimeDeps) {
  const src = path.join(repoRoot, 'node_modules', dep);
  const dst = path.join(runtimeNodeModules, dep);
  if (existsSync(src) && !existsSync(dst)) {
    mkdirSync(path.dirname(dst), { recursive: true });
    // Worktrees may use Windows junctions. The extracted ZIP must stand alone.
    cpSync(src, dst, { recursive: true, dereference: true });
    console.log('[package] Synced extra runtime dep:', dep);
  }
}

const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim();
const commit = head + (dirty ? '-dirty' : '');
writeFileSync(path.join(unpackedDir, 'BUILD-INFO'), 'source_commit=' + commit);
const runtimeDir = path.join(unpackedDir, 'resources', 'runtime');
writeFileSync(path.join(runtimeDir, 'BUILD-INFO'), 'source_commit=' + commit);
const zip = 'O-Agent-Windows-x64.zip';
const setup = 'O-Agent-Setup-x64.exe';
const runtimeBundleZip = 'o-agent-runtime-bundle.zip';
function checksum(name) {
  const digest = createHash('sha256')
    .update(readFileSync(path.join(output, name)))
    .digest('hex');
  writeFileSync(path.join(output, name + '.sha256'), digest + '  ' + name + '\n');
  return digest;
}
// Archive lightweight hot-update runtime bundle (server + web + workspace packages + runtime deps)
execFileSync('tar.exe', ['-a', '-cf', path.join(output, runtimeBundleZip), ...readdirSync(runtimeDir)], { cwd: runtimeDir });
const runtimeBundleSha = checksum(runtimeBundleZip);

// Archive the exact dependency-complete directory, then launch from an independent extraction.
execFileSync('tar.exe', ['-a', '-cf', path.join(output, zip), ...readdirSync(unpackedDir)], { cwd: unpackedDir });
checksum(zip);
execFileSync(process.execPath, [path.join(desktopDir, 'scripts/smoke.mjs')], { stdio: 'inherit' });
if (!process.argv.includes('--zip-only')) {
  build('nsis', '--prepackaged', unpackedDir);
  const { version, shellVersion } = pkg;
  const minShellVersion = typeof shellVersion === 'string' && shellVersion ? shellVersion : version;
  writeFileSync(
    path.join(output, 'windows-update.json'),
    JSON.stringify(
      {
        version,
        shellVersion: minShellVersion,
        minShellVersion,
        sha256: checksum(setup),
        runtimeBundle: {
          file: runtimeBundleZip,
          version,
          sha256: runtimeBundleSha,
          minShellVersion,
          commit,
        },
        commit,
      },
      null,
      2,
    ),
  );
}
