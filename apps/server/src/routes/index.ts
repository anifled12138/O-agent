import type { RouteRegistrar } from './context.js';
import { registerSystemRoutes, registerStaticWebRoutes } from './system.js';
import { registerNodeRoutes } from './nodes.js';
import { registerProviderRoutes } from './providers.js';
import { registerSessionRoutes } from './sessions.js';
import { registerWorkspaceRoutes } from './workspace.js';
import { registerBrowserRoutes } from './browser.js';
import { registerEvolutionRoutes } from './evolution.js';
import { registerPluginRoutes } from './plugins.js';
import { registerToolRoutes } from './tools.js';
import { registerMcpRoutes } from './mcp.js';
import { registerGitRoutes } from './git.js';
import { registerAgentRoutes } from './agents.js';
import { registerMemoryRoutes } from './memory.js';
import { registerA2ARoutes } from './a2a.js';
import { registerEvalRoutes } from './eval.js';
import { registerUiPluginRoutes } from './ui-plugins.js';
import { registerPluginLifecycleRoutes } from './plugin-lifecycle.js';
import { registerOpsRoutes } from './ops.js';

export const API_ROUTE_REGISTRARS: readonly RouteRegistrar[] = [
  registerSystemRoutes,
  registerNodeRoutes,
  registerProviderRoutes,
  registerSessionRoutes,
  registerWorkspaceRoutes,
  registerBrowserRoutes,
  registerEvolutionRoutes,
  registerPluginRoutes,
  registerToolRoutes,
  registerMcpRoutes,
  // Reserved track extension slots (pre-mounted so parallel tracks never touch app.ts)
  registerGitRoutes,
  registerAgentRoutes,
  registerMemoryRoutes,
  registerA2ARoutes,
  registerEvalRoutes,
  // Phase 2 reserved track extension slots (Track 8B / 9B / 10B)
  registerUiPluginRoutes,
  registerPluginLifecycleRoutes,
  registerOpsRoutes,
];

export { registerStaticWebRoutes };
export type {
  ConnectedLocalNode,
  LocalNodeDispatchPayload,
  RouteRegistrar,
  ServerRouteContext,
  StoredCloudLinkSetting,
} from './context.js';
