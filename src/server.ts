import Fastify from 'fastify';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyCors from '@fastify/cors';
import { leadsCreateRoute } from './routes/leads.create';
import { leadsQualifyRoute } from './routes/leads.qualify';
import { franchisorRoutes } from './routes/franchisors';
import { closePool } from './lib/db';

export async function buildApp(options: { logger?: boolean } = {}): Promise<ReturnType<typeof Fastify>> {
  const app = Fastify({
    logger: options.logger ?? (process.env.NODE_ENV !== 'test'),
    trustProxy: true,
  });

  // ── Plugins ────────────────────────────────────────────────
  await app.register(fastifyCors, {
    origin: process.env.CORS_ORIGIN ?? false,
  });

  await app.register(fastifyRateLimit, {
    global: false,
    redis: undefined, // En prod, brancher Redis pour distribuer le rate-limit
    keyGenerator: (req) => req.ip,
  });

  // ── Routes ─────────────────────────────────────────────────
  await app.register(leadsCreateRoute);
  await app.register(leadsQualifyRoute);
  await app.register(franchisorRoutes);

  // ── Health ─────────────────────────────────────────────────
  app.get('/health', async () => ({ status: 'ok', ts: new Date().toISOString() }));

  // ── Graceful shutdown ──────────────────────────────────────
  const shutdown = async (): Promise<void> => {
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return app;
}

async function start(): Promise<void> {
  const app = await buildApp();
  try {
    await app.listen({
      port: parseInt(process.env.PORT ?? '3000'),
      host: '0.0.0.0',
    });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();
