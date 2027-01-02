import { safeResolveReal } from '@harness/kernel';
import { sha256Hex, type VerificationReport } from '@harness/protocol';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { discoverVerificationCommands, type SuggestedVerificationCommand } from './verify-discovery.js';

export interface DeliveryAssertion {
  kind: 'file_exists' | 'json_valid' | 'file_deleted' | 'command_passed';
  target: string;
  ok: boolean;
  detail?: string;
}

export interface DeliveryEvidence {
  suggestedVerificationCommands?: SuggestedVerificationCommand[];
  verifiedAssertions: DeliveryAssertion[];
  unverifiedFiles: string[];
  failedAssertions: Array<{ kind: string; target: string; detail: string }>;
  honestStatus: 'verified' | 'partially_verified' | 'failed';
}

/** Issued only by local core file tools, never from model arguments or verifier specs. */
export interface ExternalWrite {
  target: string;
  canonical: string;
  digest: string;
  nodeId: string;
  sessionId: string;
  invocationId: string;
}

export async function recordExternalWrite(workspace: string, target: string, digest: string,
  identity: Pick<ExternalWrite, 'nodeId' | 'sessionId' | 'invocationId'>): Promise<ExternalWrite | undefined> {
  const file = resolve(workspace, target);
  const rel = relative(workspace, file);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return;
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) return;
  const canonical = await realpath(file).catch(() => undefined);
  if (!canonical || relative(file, canonical) !== '') return;
  return { ...identity, target, canonical, digest };
}

export interface ConsumerAcceptanceInput {
  externalWrites?: ReadonlyMap<string, ExternalWrite>;
  workspaceDir: string;
  modifiedFiles: readonly string[];
  deletedFiles?: readonly string[];
  existingVerification?: Pick<VerificationReport, 'checks'>;
  expectedDigests?: ReadonlyMap<string, string>;
}

const sourceFile = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|pyi?|rb|rs|go|java|kt|kts|scala|swift|[ch](?:pp|xx|c)?|cs|php|lua|sh|bash|ps1|sql|html?|s?css|less|dart|r|exs?|zig)$/i;

export async function resolveConsumerFile(workspaceDir: string, target: string) {
  if (!target || /(^|[\\/])\.\.([\\/]|$)|^[\\/]{2}/.test(target)) {
    throw new Error('Invalid workspace path or traversal');
  }
  // Windows short and long spellings have the same number of components.
  // Canonicalize both root spellings before checking the remaining path,
  // including when a deleted leaf cannot itself be passed to realpath.
  if (process.platform === 'win32' && isAbsolute(target)) {
    const parts = resolve(target).split(sep);
    const depth = resolve(workspaceDir).split(sep).filter(Boolean).length;
    const prefix = parts.splice(0, depth).join(sep) + sep;
    const root = await realpath(workspaceDir);
    if (root.toLowerCase() !== (await realpath(prefix)).toLowerCase()) {
      throw new Error('Absolute path outside workspace');
    }
    return safeResolveReal(root, parts.join(sep));
  }
  return safeResolveReal(workspaceDir, target);
}

async function confirmDeletion(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Claimed deletion still exists on disk');
}

async function readArtifact(path: string, json: boolean, digest?: string) {
  // Check the type before opening so a named pipe cannot block verification.
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file');
  const file = await open(path, 'r');
  try {
    if (!json && !digest) return;
    const bytes = await file.readFile();
    if (digest && 'sha256:' + sha256Hex(bytes) !== digest) throw new Error('File digest changed');
    if (json) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    await file.close();
  }
}

/** Observe the final workspace and existing verifier outcomes. Never replay commands. */
export async function runConsumerAcceptanceChecks(input: ConsumerAcceptanceInput): Promise<DeliveryEvidence> {
  const verifiedAssertions: DeliveryAssertion[] = [];
  const failedAssertions: DeliveryEvidence['failedAssertions'] = [];
  const unverifiedFiles: string[] = [];
  // Only designated verification commands count. Ordinary shell invocations and
  // background task acknowledgements provide no test/build evidence.
  for (const check of input.existingVerification?.checks ?? []) {
    if (!check.passed) {
      failedAssertions.push({ kind: 'verification', target: check.name, detail: check.summary });
    } else if (check.kind === 'command') {
      verifiedAssertions.push({ kind: 'command_passed', target: check.name, ok: true });
    }
  }
  const hasCommand = verifiedAssertions.length > 0;
  const deleted = new Set(input.deletedFiles);
  for (const target of new Set([...input.modifiedFiles, ...deleted])) {
    let kind: DeliveryAssertion['kind'] = deleted.has(target) ? 'file_deleted' : 'file_exists';
    try {
      const receipt = !deleted.has(target) ? input.externalWrites?.get(target) : undefined;
      const path = receipt ? resolve(input.workspaceDir, target) : await resolveConsumerFile(input.workspaceDir, target);
      if (receipt && (receipt.target !== target || relative(path, receipt.canonical) !== '' ||
          await realpath(path) !== receipt.canonical)) throw new Error('External delivery path changed');
      if (kind === 'file_deleted') {
        await confirmDeletion(path);
        verifiedAssertions.push({ kind, target, ok: true });
        continue;
      }
      const name = normalize(target).replace(/[\\/]$/, '');
      const json = await readArtifact(path, /\.json$/i.test(name), receipt?.digest ?? input.expectedDigests?.get(target));
      verifiedAssertions.push({ kind, target, ok: true });
      if (json !== undefined) {
        kind = 'json_valid';
        JSON.parse(json);
        verifiedAssertions.push({ kind, target, ok: true });
      } else if ((!hasCommand || receipt) && sourceFile.test(name)) {
        unverifiedFiles.push(target);
      }
    } catch (error) {
      failedAssertions.push({ kind, target, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  const honestStatus = failedAssertions.length ? 'failed' : unverifiedFiles.length ? 'partially_verified' : 'verified';
  return {
    verifiedAssertions, unverifiedFiles, failedAssertions,
    honestStatus,
    ...(honestStatus === 'partially_verified' && {
      suggestedVerificationCommands: await discoverVerificationCommands(input.workspaceDir, unverifiedFiles),
    }),
  };
}
