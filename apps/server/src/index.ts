import { confirmExtensionAccess } from './plugins/extension-consent.js';
import http from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { loadOrCreateMasterSecret } from '@harness/provider';
import { HarnessServerApp } from './app.js';

const PORT = Number(process.env.HARNESS_PORT ?? 8787);
const RUNTIME_KIND = (process.env.HARNESS_RUNTIME_KIND === 'local' ? 'local' : 'cloud') as 'cloud' | 'local';
const HOST = process.env.HARNESS_HOST ?? (RUNTIME_KIND === 'local' ? '127.0.0.1' : '0.0.0.0');
const DATA_DIR = path.resolve(process.env.HARNESS_DATA_DIR ?? path.join(process.cwd(), 'data-v2'));
process.env.O_AGENT_CAS_DIR ??= path.join(DATA_DIR, 'cas');
const RUNTIME_ID = process.env.HARNESS_RUNTIME_ID ?? (RUNTIME_KIND === 'cloud' ? 'node_cloud_primary' : 'node_local_primary');
const RUNTIME_NAME =
  process.env.HARNESS_RUNTIME_NAME ??
  (RUNTIME_KIND === 'cloud' ? 'Cloud Runtime (Ubuntu)' : 'Local Runtime');
const AUTH_TOKEN = process.env.HARNESS_AUTH_TOKEN || undefined;
const { masterSecret: MASTER_SECRET, fallbackSecrets: FALLBACK_SECRETS } = loadOrCreateMasterSecret(
  DATA_DIR,
  process.env.HARNESS_MASTER_SECRET,
);

const candidateWebDist = path.resolve(
  process.env.HARNESS_WEB_DIST ?? path.join(import.meta.dirname, '../../web/dist'),
);
const webDistDir = existsSync(path.join(candidateWebDist, 'index.html'))
  ? candidateWebDist
  : undefined;

async function main() {
  const harness = new HarnessServerApp({
    dataDir: DATA_DIR, confirmExtensionAccess,
    webDistDir,
    runtimeId: RUNTIME_ID,
    runtimeName: RUNTIME_NAME,
    runtimeKind: RUNTIME_KIND,
    authToken: AUTH_TOKEN,
    masterSecret: MASTER_SECRET,
    fallbackMasterSecrets: FALLBACK_SECRETS,
  });
  await harness.init();

  const requestListener = getRequestListener(harness.app.fetch);
  const server = http.createServer(requestListener);

  const wss = new WebSocketServer({ server, path: '/ws/node' });
  wss.on('connection', (ws) => {
    harness.handleLocalNodeSocket(ws);
  });

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Harness V2] Received ${signal}, shutting down gracefully...`);
    const forceTimer = setTimeout(() => process.exit(1), 5000);
    forceTimer.unref?.();
    try {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await harness.shutdown();
    } catch (err) {
      console.error('[Harness V2] Shutdown error:', err);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));

  server.listen(PORT, HOST, () => {
    console.log(`[Harness V2] ${RUNTIME_NAME} listening on http://${HOST}:${PORT}`);
    console.log(`[Harness V2] WebSocket Node Relay ready at ws://${HOST}:${PORT}/ws/node`);
    if (webDistDir) {
      console.log(`[Harness V2] Serving Web UI bundle from ${webDistDir}`);
    }
  });
}

main().catch((err) => {
  console.error('[Harness V2] Fatal startup error:', err);
  process.exit(1);
});
