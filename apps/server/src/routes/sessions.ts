import type { Hono } from 'hono';
import type { ServerRouteContext } from './context.js';
import { registerSessionCrud } from './sessions-crud.js';
import { registerSessionChat, registerSessionControls } from './sessions-chat.js';
import { registerSessionSteps, registerSessionHistory } from './sessions-history.js';

export function registerSessionRoutes(app: Hono, ctx: ServerRouteContext): void {
  // The approval middleware must wrap every subsequent API route.
  registerSessionCrud(app, ctx);
  registerSessionChat(app, ctx);
  registerSessionSteps(app, ctx);
  registerSessionControls(app, ctx);
  registerSessionHistory(app, ctx);
}
