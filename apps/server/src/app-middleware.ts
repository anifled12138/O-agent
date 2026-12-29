import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { API_ROUTE_REGISTRARS, registerStaticWebRoutes, type ServerRouteContext } from './routes/index.js';

export function isValidAuthToken(config: ServerRouteContext['config'], candidate?: string | null): boolean {
  if (!config.authToken) return true;
  if (!candidate) return false;
  const expected = Buffer.from(config.authToken, 'utf8');
  const provided = Buffer.from(candidate, 'utf8');
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

export function createHttpApp(context: Omit<ServerRouteContext, 'extraOrigins' | 'isValidAuthToken'>): Hono {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error('Unhandled server error', error);
    return c.text('Internal Server Error', 500);
  });

  const extraOrigins = (process.env.HARNESS_CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  app.use(
    '/api/*',
    cors({
      origin: (origin) => {
        if (!origin) return origin;
        if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return origin;
        if (extraOrigins.includes(origin)) return origin;
        return '';
      },
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
    }),
  );

  app.use('/api/v2/*', async (c, next) => {
    if (c.req.path === '/api/v2/health') return next();
    if (!context.config.authToken) return next();
    const auth = c.req.header('authorization')?.replace(/^Bearer\s+/i, '').trim();
    const q = c.req.query('token');
    if (!isValidAuthToken(context.config, auth) && !isValidAuthToken(context.config, q)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    return next();
  });

  const routeCtx: ServerRouteContext = {
    ...context,
    extraOrigins,
    isValidAuthToken: candidate => isValidAuthToken(context.config, candidate),
  };
  for (const register of API_ROUTE_REGISTRARS) register(app, routeCtx);
  // Static assets and the SPA fallback must be registered after all API and public routes.
  registerStaticWebRoutes(app, routeCtx);
  return app;
}
