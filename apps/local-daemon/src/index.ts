import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import WebSocket from 'ws';
import {
  newId,
  type DAGGraph,
  type RuntimeNodeInfo,
  type WsControlMessage,
} from '@harness/protocol';
import { createCoreToolsPlugin, Microkernel } from '@harness/kernel';
import { BootstrapEngine } from '@harness/bootstrap';
import { ReActDagEngine } from '@harness/dag';
import { HandoffManager } from '@harness/sync';

const CLOUD_WS_URL = process.env.HARNESS_CLOUD_WS ?? 'ws://127.0.0.1:8787/ws/node';
const AUTH_TOKEN = process.env.HARNESS_AUTH_TOKEN ?? '';
const NODE_ID = process.env.HARNESS_NODE_ID ?? `local_${os.hostname().toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
const NODE_NAME = process.env.HARNESS_NODE_NAME ?? `${os.hostname()} (Local PC)`;
const WORKSPACE_ROOT = path.resolve(process.env.HARNESS_WORKSPACE_ROOT ?? path.join(os.homedir(), '.harness-v2-workspaces'));

/**
 * Local Harness Runtime Daemon:
 * Runs the EXACT SAME Microkernel + ReAct-DAG + Bootstrap Engine on the user's PC,
 * connects outbound to the Cloud Server over WSS for remote control & seamless Cloud Context Handoff.
 */
async function main() {
  const kernel = new Microkernel(NODE_ID);
  const bootstrap = new BootstrapEngine(kernel);
  const dag = new ReActDagEngine(kernel);
  const handoff = new HandoffManager();

  await kernel.mountPlugin(createCoreToolsPlugin());
  await kernel.mountPlugin(bootstrap.createMetaToolsPlugin());
  await fs.mkdir(WORKSPACE_ROOT, { recursive: true });

  const localTasks = new Map<string, { logicalTaskId: string; graph: DAGGraph; workspaceDir: string }>();

  function connect() {
    console.log(`[Local Daemon] Connecting to Cloud Control Plane: ${CLOUD_WS_URL} ...`);
    const ws = new WebSocket(CLOUD_WS_URL);
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let unsubscribeEvents: (() => void) | null = null;

    ws.on('open', () => {
      const nodeInfo: RuntimeNodeInfo = {
        sessionTransfer: false,
        nodeId: NODE_ID,
        name: NODE_NAME,
        kind: 'local',
        os: `${os.platform()} ${os.release()}`,
        arch: os.arch(),
        status: 'online',
        workspaceRoot: WORKSPACE_ROOT,
        activeTaskIds: Array.from(localTasks.keys()),
        capabilityEpoch: kernel.currentEpoch,
        lastHeartbeatAt: new Date().toISOString(),
      };
      const registerMsg: WsControlMessage = {
        type: 'node.register',
        token: AUTH_TOKEN,
        node: nodeInfo,
      };
      ws.send(JSON.stringify(registerMsg));

      unsubscribeEvents = kernel.events.subscribe((event) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stream.event', event } satisfies WsControlMessage));
        }
      });

      heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'node.heartbeat',
              nodeId: NODE_ID,
              activeTaskIds: Array.from(localTasks.keys()),
              capabilityEpoch: kernel.currentEpoch,
              timestamp: new Date().toISOString(),
            } satisfies WsControlMessage),
          );
        }
      }, 10000);
    });

    ws.on('message', async (raw) => {
      let msg: WsControlMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as WsControlMessage;
      } catch {
        return;
      }

      if (msg.type === 'node.registered') {
        if (msg.ok) {
          console.log(`[Local Daemon] Registered as "${NODE_NAME}" (${NODE_ID}). Ready for remote control & handoff!`);
        } else {
          console.error(`[Local Daemon] Registration rejected: ${msg.error}`);
        }
      } else if (msg.type === 'remote.dispatch_task') {
        try {
          const wsDir = path.join(WORKSPACE_ROOT, msg.taskId);
          await fs.mkdir(wsDir, { recursive: true });
          const graph = dag.createGraph({
            taskId: msg.taskId,
            title: String(msg.options?.title ?? msg.goal.slice(0, 48)),
            rootGoal: msg.goal,
            nodes: [
              {
                id: 'n_local_prep',
                title: '本地工作区准备',
                goal: `Prepare local workspace for: ${msg.goal}`,
                toolName: 'fs_write',
                toolArgs: {
                  path: 'local-context.md',
                  content: `# Local Context (${NODE_NAME})\n\nGoal: ${msg.goal}\n`,
                },
                effectClass: 'compensatable',
              },
              {
                id: 'n_local_deliver',
                title: '待云端/人工审批的交付阶段',
                goal: `Finalize delivery for: ${msg.goal}`,
                toolName: 'fs_write',
                toolArgs: { path: 'FINAL.md', content: `# Delivered\n${msg.goal}\n` },
                effectClass: 'irreversible',
              },
            ],
            edges: [{ from: 'n_local_prep', to: 'n_local_deliver', kind: 'data' }],
          });
          const res = await dag.execute(graph, {
            workspaceDir: wsDir,
            autoApproveIrreversible: Boolean(msg.options?.autoApproveIrreversible),
          });
          localTasks.set(msg.taskId, {
            logicalTaskId: newId('ltask'),
            graph: res.graph,
            workspaceDir: wsDir,
          });
          ws.send(
            JSON.stringify({
              type: 'remote.ack',
              requestId: msg.requestId,
              ok: true,
              result: { dag: res.graph, workspaceDir: wsDir },
            } satisfies WsControlMessage),
          );
        } catch (err) {
          ws.send(
            JSON.stringify({
              type: 'remote.ack',
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            } satisfies WsControlMessage),
          );
        }
      } else if (msg.type === 'handoff.request_export') {
        const task = localTasks.get(msg.taskId);
        if (!task) {
          ws.send(
            JSON.stringify({
              type: 'remote.ack',
              requestId: msg.requestId,
              ok: false,
              error: `Task ${msg.taskId} not found on local node`,
            } satisfies WsControlMessage),
          );
          return;
        }
        const bundle = await handoff.exportBundle({
          logicalTaskId: task.logicalTaskId,
          sourceSegmentId: msg.taskId,
          segmentIndex: 1,
          sourceNodeId: NODE_ID,
          targetNodeId: msg.targetNodeId,
          graph: task.graph,
          kernel,
          workspaceDir: task.workspaceDir,
        });
        ws.send(
          JSON.stringify({
            type: 'handoff.bundle',
            requestId: msg.requestId,
            bundle,
          } satisfies WsControlMessage),
        );
      }
    });

    ws.on('close', () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (unsubscribeEvents) unsubscribeEvents();
      console.log('[Local Daemon] Disconnected from Cloud. Reconnecting in 5s...');
      setTimeout(connect, 5000);
    });

    ws.on('error', (err) => {
      console.error('[Local Daemon] WebSocket error:', err.message);
    });
  }

  connect();
}

main().catch((err) => {
  console.error('[Local Daemon] Fatal error:', err);
  process.exit(1);
});
