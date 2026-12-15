import http from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { HarnessServerApp } from './app.js';

const PORT = Number(process.env.HARNESS_PORT ?? 8787);
const HOST = process.env.HARNESS_HOST ?? '0.0.0.0';
const DATA_DIR = path.resolve(process.env.HARNESS_DATA_DIR ?? path.join(process.cwd(), 'data-v2'));
const RUNTIME_KIND = (process.env.HARNESS_RUNTIME_KIND === 'local' ? 'local' : 'cloud') as 'cloud' | 'local';
const RUNTIME_ID = process.env.HARNESS_RUNTIME_ID ?? (RUNTIME_KIND === 'cloud' ? 'node_cloud_primary' : 'node_local_primary');
const RUNTIME_NAME =
  process.env.HARNESS_RUNTIME_NAME ??
  (RUNTIME_KIND === 'cloud' ? 'Cloud Runtime (Ubuntu)' : 'Local Runtime');
const AUTH_TOKEN = process.env.HARNESS_AUTH_TOKEN || undefined;
const MASTER_SECRET = process.env.HARNESS_MASTER_SECRET ?? 'dev-harness-v2-master-secret-change-in-prod';

const candidateWebDist = path.resolve(
  process.env.HARNESS_WEB_DIST ?? path.join(import.meta.dirname, '../../web/dist'),
);
const webDistDir = existsSync(path.join(candidateWebDist, 'index.html'))
  ? candidateWebDist
  : undefined;

async function main() {
  const harness = new HarnessServerApp({
    dataDir: DATA_DIR,
    webDistDir,
    runtimeId: RUNTIME_ID,
    runtimeName: RUNTIME_NAME,
    runtimeKind: RUNTIME_KIND,
    authToken: AUTH_TOKEN,
    masterSecret: MASTER_SECRET,
  });
  await harness.init();

  const requestListener = getRequestListener(harness.app.fetch);
  const server = http.createServer(requestListener);

  const wss = new WebSocketServer({ server, path: '/ws/node' });
  wss.on('connection', (ws) => {
    harness.handleLocalNodeSocket(ws);
  });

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
