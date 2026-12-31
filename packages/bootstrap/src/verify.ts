import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schemaFor } from '@harness/kernel';
import type { JsonSchema, PermissionManifest } from '@harness/protocol';
import { HostResourceBroker, runBrokeredCapability, runPureFragment } from '@harness/sandbox';

type Input = Record<string, unknown>;
export interface CapabilityVerifyContract {
  smokeCase: { input: Input; expectOk?: boolean; expectKeys?: string[]; expectContains?: string };
  negativeCase: { input: Input; expectOk?: false; expectErrorContains?: string };
  permissionsScope: { allowedHosts?: string[]; allowFsWrite?: boolean; allowNetwork?: boolean; executionTier?: string };
  userModifiedHash?: string | null;
}

const input: JsonSchema = { type: 'object' };
const text: JsonSchema = { type: 'string' };
const flag: JsonSchema = { type: 'boolean' };
const strings: JsonSchema = { type: 'array', items: text };
const fields = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema =>
  ({ type: 'object', properties, required, additionalProperties: false });

export const verifyContractSchema = fields({
  smokeCase: fields({ input, expectOk: flag, expectKeys: strings, expectContains: text }, ['input']),
  negativeCase: fields({ input, expectOk: { type: 'boolean', enum: [false] }, expectErrorContains: text }, ['input']),
  permissionsScope: fields({ allowedHosts: strings, allowFsWrite: flag, allowNetwork: flag, executionTier: text }),
  // SHA-256 is encoded as 64 hexadecimal digits, optionally tagged like computeDigest.
  userModifiedHash: { ...text, ...{ nullable: true, pattern: '^(sha256:)?[a-fA-F0-9]{64}$' } },
}, ['smokeCase', 'negativeCase', 'permissionsScope']);

export function parseVerifyContract(value: unknown) {
  const validate = schemaFor(verifyContractSchema);
  if (!validate(value)) throw Error('Invalid verifyContract: ' + JSON.stringify(validate.errors));
  return structuredClone(value) as CapabilityVerifyContract;
}

type Candidate = { sourceCode: string; permissions: PermissionManifest; tier: string };
export function permissionScope({ permissions, tier }: Omit<Candidate, 'sourceCode'>) {
  return { allowedHosts: [...permissions.netHttpsHosts], allowNetwork: !!permissions.netHttpsHosts.length,
    allowFsWrite: !!permissions.fsWritePaths.length, executionTier: tier };
}

export function checkPermissionScope(candidate: Omit<Candidate, 'sourceCode'>,
  scope: CapabilityVerifyContract['permissionsScope']) {
  checkRequestedScope(permissionScope(candidate), scope);
}

export function checkRequestedScope(actual: CapabilityVerifyContract['permissionsScope'],
  scope: CapabilityVerifyContract['permissionsScope']) {
  const tiers = ['L1_FRAGMENT', 'L2_CAPSULE', 'L3_RELEASE'];
  if (actual.executionTier !== undefined && (!tiers.includes(actual.executionTier) ||
      (scope.executionTier !== undefined && tiers.indexOf(actual.executionTier) > tiers.indexOf(scope.executionTier))))
    throw Error('permissionsScope.executionTier exceeded: ' + actual.executionTier);
  for (const host of actual.allowedHosts ?? [])
    if (!scope.allowedHosts?.includes(host)) throw Error('permissionsScope.allowedHosts exceeded: ' + host);
  if (actual.allowNetwork && !(scope.allowNetwork ?? scope.allowedHosts?.length))
    throw Error('permissionsScope.allowNetwork denied');
  if (actual.allowFsWrite && !scope.allowFsWrite) throw Error('permissionsScope.allowFsWrite denied');
}

export async function isolatedProbe({ sourceCode, permissions, tier }: Candidate, input: Input) {
  const { timeoutMs, maxMemoryMb } = permissions;
  const params = { input, sourceCode, timeoutMs, maxMemoryMb };
  if (tier !== 'L3_RELEASE') return (await runPureFragment(params)).output;
  const scratch = await mkdtemp(join(tmpdir(), 'capability-probe-'));
  try {
    const broker = new HostResourceBroker('probe', scratch,
      { ...permissions, netHttpsHosts: [], secretNames: [], trustedCommands: [] });
    return (await runBrokeredCapability({ ...params, broker })).output;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export interface Publication {
  liveDigest: string;
  publishedDigest: string;
  forceOverwriteUserEdit?: boolean;
}

export function preservedEdit(publication: Publication, userModifiedHash?: string | null) {
  const { liveDigest, publishedDigest, forceOverwriteUserEdit } = publication;
  if (forceOverwriteUserEdit !== true && (liveDigest !== publishedDigest || userModifiedHash))
    return { ok: false as const, status: 'user_modified_preserved' as const, liveDigest, publishedDigest,
      userModifiedHash: userModifiedHash ?? liveDigest, error: 'Manual edits preserved. Explicit overwrite required.' };
}

export async function verifyCapabilityContract(candidate: Candidate, contract: CapabilityVerifyContract,
  publication?: Publication) {
  const { smokeCase, negativeCase, permissionsScope, userModifiedHash } = parseVerifyContract(contract);
  const edit = publication ? preservedEdit(publication, userModifiedHash) : userModifiedHash
    ? preservedEdit({ liveDigest: userModifiedHash, publishedDigest: '' }, userModifiedHash) : undefined;
  if (edit) return edit;
  checkPermissionScope(candidate, permissionsScope);
  for (const [name, test, expected] of [
    ['smokeCase', smokeCase, smokeCase.expectOk ?? true], ['negativeCase', negativeCase, false],
  ] as const) {
    let output: Input;
    try {
      output = await isolatedProbe(candidate, test.input);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // Audit, transport, quota and worker failures are never evidence of input rejection.
      if (expected || (e as NodeJS.ErrnoException).code !== 'ERR_WORKER_RUNTIME' ||
          message.includes('worker exited unexpectedly')) throw Error(name + ': ' + message);
      output = { ok: false, error: message.replace(/^L1 fragment runtime error: /, '') };
    }
    const ok = output.ok !== false && output.status !== 'failed';
    if (ok !== expected) throw Error(name + '.expectOk: expected ' + expected + ', got ' + ok);
    if (name === 'smokeCase') {
      for (const key of smokeCase.expectKeys ?? [])
        if (!Object.hasOwn(output, key)) throw Error('smokeCase.expectKeys: missing ' + key);
      if (smokeCase.expectContains && !JSON.stringify(output).includes(smokeCase.expectContains))
        throw Error('smokeCase.expectContains: missing ' + smokeCase.expectContains);
    } else if (negativeCase.expectErrorContains &&
        !String(output.error ?? output.message ?? '').includes(negativeCase.expectErrorContains))
      throw Error('negativeCase.expectErrorContains: missing ' + negativeCase.expectErrorContains);
  }
  return { ok: true as const, status: 'verified' as const };
}
