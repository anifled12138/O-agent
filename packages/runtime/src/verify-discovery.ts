import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

export interface SuggestedVerificationCommand {
  kind: 'typecheck' | 'test' | 'build' | 'lint';
  command: string;
  sourceFile: string;
  reason: string;
  /** Static screening only. Execution still requires normal workspace permissions. */
  safeReadOnly: true;
}

// Only inspect fixed root entries. Never follow a manifest link or open a pipe.
async function inspect(root: string, name: string, readBody = false): Promise<string | undefined> {
  try {
    const path = join(root, name);
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile() || relative(root, await realpath(path)) !== name) return;
    if (!readBody) return name;
    const file = await open(path, 'r');
    try {
      const current = await file.stat({ bigint: true });
      if (current.isFile() && current.dev === entry.dev && current.ino === entry.ino) {
        return await file.readFile('utf8');
      }
    } finally {
      await file.close();
    }
  } catch {
    // Absent, inaccessible or changing manifests provide no evidence for a suggestion.
    return undefined;
  }
}

async function packageManager(root: string) {
  if (await inspect(root, 'pnpm-lock.yaml')) return 'pnpm';
  if (await inspect(root, 'yarn.lock')) return 'yarn';
  if (await inspect(root, 'bun.lockb') || await inspect(root, 'bun.lock')) return 'bun';
  return 'npm';
}

const scriptsByKind = {
  typecheck: 'typecheck', check: 'typecheck', lint: 'lint', test: 'test', build: 'build',
} as const;

function readScripts(body: string): Record<string, unknown> {
  try {
    const scripts = JSON.parse(body)?.scripts;
    if (scripts && typeof scripts === 'object' && !Array.isArray(scripts)) return scripts;
  } catch {
    // Invalid JSON cannot identify a project script.
  }
  return {};
}

function screened(body: unknown): boolean {
  if (typeof body !== 'string' || !body.trim()) return false;
  const plain = body.replace(/['"]/g, '').replace(/\\/g, '/');
  return !/no (?:test|tests) specified|^\s*(?:echo|exit|true|false|printf)\b/i.test(plain)
    && !/\b(?:rm|rmdir|rimraf|del|erase|rd|remove-item|unlink|mkfs|shred|truncate)\b/i.test(plain)
    && !/\b(?:publish|deploy|curl|wget|invoke-webrequest|invoke-restmethod|push|scp|rsync)\b/i.test(plain)
    && !/\bgit\s+(?:clean|reset|restore|checkout|commit)\b/i.test(plain)
    && !/\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|ci|add|remove|uninstall|update|upgrade)\b/i.test(plain)
    && !/\b(?:node|bun|deno)\s+(?:-e|--eval)\b/i.test(plain)
    && !/--(?:fix|write)\b|[>\x60]|\$\(/i.test(plain);
}

/** Suggest checks from local metadata only. Never run scripts or count them as passed. */
export async function discoverVerificationCommands(
  workspaceDir: string, modifiedFiles?: readonly string[],
): Promise<SuggestedVerificationCommand[]> {
  const matches = (pattern: RegExp) => !modifiedFiles || modifiedFiles.some(file => pattern.test(file));
  const node = matches(/\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|s?css|less)$|(?:^|[\\/])(?:package|tsconfig)\.json$/i);
  const python = matches(/\.pyi?$|(?:^|[\\/])(?:pyproject\.toml|pytest\.ini|\.?mypy\.ini|\.?ruff\.toml)$/i);
  const rust = matches(/\.rs$|(?:^|[\\/])Cargo\.toml$/i);
  const go = matches(/\.go$|(?:^|[\\/])go\.mod$/i);
  if (!workspaceDir || !(node || python || rust || go)) return [];
  const root = await realpath(workspaceDir).catch(() => undefined);
  if (!root) return [];

  const results: SuggestedVerificationCommand[] = [];
  function add(kind: SuggestedVerificationCommand['kind'], command: string, sourceFile: string, reason: string) {
    results.push({ kind, command, sourceFile, reason, safeReadOnly: true });
  }

  if (node) {
    const body = await inspect(root, 'package.json', true);
    if (body) {
      const scripts = readScripts(body);
      const manager = await packageManager(root);
      for (const [name, kind] of Object.entries(scriptsByKind)) {
        // Package managers can implicitly run lifecycle hooks around the selected script.
        if (!screened(scripts[name]) || ['pre', 'post'].some(prefix =>
          Object.hasOwn(scripts, prefix + name) && !screened(scripts[prefix + name]))) continue;
        const invocation = name === 'test' && manager !== 'bun' ? 'test' : 'run ' + name;
        add(kind, manager + ' ' + invocation, 'package.json', 'Declared scripts.' + name);
      }
    }
  }
  if (python) {
    const toml = await inspect(root, 'pyproject.toml', true);
    const projectSource = (header: RegExp) => toml && header.test(toml) ? 'pyproject.toml' : undefined;
    const mypy = await inspect(root, 'mypy.ini') ?? await inspect(root, '.mypy.ini')
      ?? projectSource(/^[ \t]*\[tool\.mypy(?:\.[^\]\r\n]+)?\][ \t]*(?:#.*)?$/m);
    const ruff = await inspect(root, 'ruff.toml') ?? await inspect(root, '.ruff.toml')
      ?? projectSource(/^[ \t]*\[tool\.ruff(?:\.[^\]\r\n]+)?\][ \t]*(?:#.*)?$/m);
    const pytest = await inspect(root, 'pytest.ini')
      ?? projectSource(/^[ \t]*\[tool\.pytest(?:\.ini_options)?\][ \t]*(?:#.*)?$/m);
    if (mypy) add('typecheck', 'mypy', mypy, 'Found mypy configuration');
    if (ruff) add('lint', 'ruff check', ruff, 'Found Ruff configuration');
    if (pytest) add('test', 'pytest', pytest, 'Found pytest configuration');
  }
  if (rust && await inspect(root, 'Cargo.toml')) {
    add('typecheck', 'cargo check', 'Cargo.toml', 'Check Rust sources');
    add('test', 'cargo test', 'Cargo.toml', 'Run Rust tests');
  }
  if (go && await inspect(root, 'go.mod')) {
    add('lint', 'go vet ./...', 'go.mod', 'Run Go static analysis');
    add('test', 'go test ./...', 'go.mod', 'Test Go module packages');
  }
  const priority = { typecheck: 0, lint: 1, test: 2, build: 3 };
  return results.sort((a, b) => priority[a.kind] - priority[b.kind]);
}
