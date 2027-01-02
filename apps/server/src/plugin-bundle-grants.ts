import { computeDigest, type PermissionManifest } from '@harness/protocol';

// Settings grants belong to exact code and authority, not a mutable tool name or version label.
export function bundleSecretKey(name: string, sourceCode: string, permissions: PermissionManifest, secret: string) {
  return 'grant:' + encodeURIComponent(secret) + ':' + computeDigest({ name, sourceCode, permissions, secret });
}
