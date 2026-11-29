import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { AppError, RemoteError, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { JobQueue } from '../jobs/queue.js';
import type { Logger } from '../obs/logger.js';
import { queueDepth, registry } from '../obs/metrics.js';
import { decide, decideWrite } from '../policy/evaluate.js';
import { createRecordAs, deleteRecordAs, getRecordAs, listRecordsAs, updateRecordAs, type ProxyCtx } from '../policy/proxy.js';
import { ACTIONS } from '../policy/schema.js';
import { requestSimulation } from '../policy/simulate.js';
import { authenticate, createToken, getPublished, listVersions, publish, revokeToken, saveDraft, setUserAttributes, syncUsers, userCtx } from '../policy/store.js';
import { seedSandbox } from '../sandbox/seed.js';

export interface AppDeps {
  db: Db; hl: HighLevelClient; queue: JobQueue; log: Logger;
  config: Pick<Config, 'HIGHLEVEL_MODE'> & { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number; LIST_MAX_SCAN_PAGES?: number };
  isShuttingDown?: () => boolean;
}

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)).replace(`${path.sep}dist${path.sep}`, path.sep), '../../web');
const hlId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const objectKey = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);
const recordInput = z.object({
  owner: z.array(hlId).max(50).optional(),
  followers: z.array(hlId).max(200).optional(),
  properties: z.record(z.string().regex(/^[A-Za-z0-9_.]{1,100}$/), z.unknown()).refine((p) => Object.keys(p).length <= 200, 'at most 200 properties').optional(),
}).strict();

function registerOps(app: FastifyInstance, db: Db, queue: JobQueue, isShuttingDown: () => boolean = () => false) {
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ok: false, reason: 'shutting_down' });
    await db.query('SELECT 1');
    return { ok: true };
  });
  app.get('/metrics', async (_req, reply) => {
    for (const [status, n] of Object.entries(await queue.depth())) queueDepth.set({ status }, n);
    return reply.type(registry.contentType).send(await registry.metrics());
  });
}

export function buildOpsApp(deps: Pick<AppDeps, 'db' | 'queue' | 'log' | 'isShuttingDown'>) {
  const app = Fastify({ loggerInstance: deps.log, disableRequestLogging: true });
  registerOps(app as unknown as FastifyInstance, deps.db, deps.queue, deps.isShuttingDown);
  return app;
}

export function buildApp(deps: AppDeps) {
  const { db, hl, queue, config } = deps;
  const app = Fastify({ loggerInstance: deps.log, genReqId: () => randomUUID(), bodyLimit: 256 * 1024 });

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch (err) { Object.assign(err as Error, { statusCode: 400 }); done(err as Error, undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.status(400).send({ error: 'bad_request', issues: err.issues });
    if (err instanceof AppError) return reply.status(err.httpStatus).send({ error: err.code, message: err.message, details: err.details });
    if (err instanceof RemoteError) return reply.status(err.retryable ? 503 : 502).send({ error: 'highlevel_error', status: err.status, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: 'internal', requestId: req.id });
  });

  // shortcut: in-memory per instance, limits multiply by replica count; move to Redis or the gateway when running several API pods.
  const limit = config.RATE_LIMIT_PER_MINUTE ?? 600;
  const windows = new Map<string, { count: number; resetAt: number }>();
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    const now = Date.now();
    if (windows.size > 10_000) for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    // Keyed by client IP: an Authorization header is attacker-chosen until it has been verified, so keying
    // on it would let a caller dodge the limit (and grow this map) by rotating fake values.
    const key = req.ip;
    const max = limit;
    // Fail closed rather than grow without bound under a flood of distinct addresses.
    if (!windows.has(key) && windows.size >= 10_000) { reply.header('retry-after', 60); return reply.status(429).send({ error: 'rate_limited' }); }
    const w = windows.get(key);
    if (!w || w.resetAt <= now) { windows.set(key, { count: 1, resetAt: now + 60_000 }); return; }
    if (++w.count > max) {
      reply.header('retry-after', Math.ceil((w.resetAt - now) / 1000));
      return reply.status(429).send({ error: 'rate_limited' });
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    // Only honoured over HTTPS (behind the TLS-terminating proxy); harmless on plain HTTP.
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
  });

  // Admin surface: the shared API_KEY. Required in live mode (enforced in loadConfig); open only in an unconfigured sandbox.
  const bearer = (req: FastifyRequest) => (req.headers.authorization ?? '').replace(/^Bearer /, '');
  if (config.API_KEY) {
    const expected = Buffer.from(config.API_KEY);
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/v1/admin/') && !req.url.startsWith('/v1/sandbox/')) return;
      const got = Buffer.from(bearer(req));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.status(401).send({ error: 'unauthorized' });
    });
  }

  const headerToken = z.string().max(200).regex(/^[\w.@:+-]+$/, 'only letters, digits and . @ : + - _');
  const actorOf = (h: Record<string, unknown>) => (h['x-actor'] === undefined ? 'admin' : `admin:${headerToken.parse(h['x-actor'])}`);
  const locParam = z.object({ loc: hlId });

  /** End-user surface: a personal token identifies the sub-account and the user. No user can act as another. */
  const asUser = async (req: FastifyRequest, key: string): Promise<ProxyCtx> => {
    const { locationId, user } = await authenticate(db, bearer(req));
    return { db, hl, locationId, objectKey: key, user, maxScanPages: config.LIST_MAX_SCAN_PAGES ?? 10 };
  };

  registerOps(app as unknown as FastifyInstance, db, queue, deps.isShuttingDown);
  const ui = readFile(path.join(webDir, 'index.html'), 'utf8').then((html) => {
    const hash = (re: RegExp) => `'sha256-${createHash('sha256').update(re.exec(html)?.[1] ?? '').digest('base64')}'`;
    const csp = `default-src 'none'; script-src ${hash(/<script>([\s\S]*?)<\/script>/)}; style-src ${hash(/<style>([\s\S]*?)<\/style>/)}; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    return { html, csp };
  });
  app.get('/', async (_req, reply) => {
    const { html, csp } = await ui;
    return reply.type('text/html').header('content-security-policy', csp).send(html);
  });

  // ---- End-user records API (enforced).
  app.get('/v1/me', async (req) => {
    const { locationId, user } = await authenticate(db, bearer(req));
    return { locationId, ...user };
  });
  app.get('/v1/objects/:key/records', async (req) => {
    const { key } = z.object({ key: objectKey }).parse(req.params);
    const q = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().max(200).optional() }).parse(req.query);
    return listRecordsAs(await asUser(req, key), q.limit, q.cursor);
  });
  app.get('/v1/objects/:key/records/:id', async (req) => {
    const { key, id } = z.object({ key: objectKey, id: hlId }).parse(req.params);
    return getRecordAs(await asUser(req, key), id);
  });
  app.post('/v1/objects/:key/records', async (req, reply) => {
    const { key } = z.object({ key: objectKey }).parse(req.params);
    return reply.status(201).send(await createRecordAs(await asUser(req, key), recordInput.parse(req.body)));
  });
  app.patch('/v1/objects/:key/records/:id', async (req) => {
    const { key, id } = z.object({ key: objectKey, id: hlId }).parse(req.params);
    return updateRecordAs(await asUser(req, key), id, recordInput.parse(req.body));
  });
  app.delete('/v1/objects/:key/records/:id', async (req, reply) => {
    const { key, id } = z.object({ key: objectKey, id: hlId }).parse(req.params);
    await deleteRecordAs(await asUser(req, key), id);
    return reply.status(204).send();
  });

  // ---- Admin API.
  app.post('/v1/admin/locations/:loc/users/sync', async (req) => {
    const { loc } = locParam.parse(req.params);
    return { synced: await syncUsers(db, hl, loc, actorOf(req.headers)) };
  });
  app.get('/v1/admin/locations/:loc/users', async (req) => {
    const { loc } = locParam.parse(req.params);
    return { items: (await db.query('SELECT user_id, name, role, teams, attrs, synced_at FROM users WHERE location_id=$1 ORDER BY user_id', [loc])).rows };
  });
  app.put('/v1/admin/locations/:loc/users/:userId', async (req) => {
    const { loc, userId } = locParam.extend({ userId: hlId }).parse(req.params);
    const body = z.object({ teams: z.array(z.string().max(100)).max(50).optional(), attrs: z.record(z.string().max(50), z.union([z.string().max(200), z.number(), z.boolean()])).optional() }).strict().parse(req.body);
    await setUserAttributes(db, loc, userId, body, actorOf(req.headers));
    return userCtx(db, loc, userId);
  });
  app.post('/v1/admin/locations/:loc/users/:userId/tokens', async (req, reply) => {
    const { loc, userId } = locParam.extend({ userId: hlId }).parse(req.params);
    const { label } = z.object({ label: z.string().max(100).optional() }).strict().parse(req.body ?? {});
    return reply.status(201).send(await createToken(db, loc, userId, label, actorOf(req.headers)));
  });
  app.delete('/v1/admin/tokens/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await revokeToken(db, id, actorOf(req.headers));
    return reply.status(204).send();
  });

  app.post('/v1/admin/locations/:loc/objects/:key/policies', async (req, reply) => {
    const { loc, key } = locParam.extend({ key: objectKey }).parse(req.params);
    const { doc } = z.object({ doc: z.unknown() }).strict().parse(req.body);
    return reply.status(201).send(await saveDraft(db, loc, key, doc, actorOf(req.headers)));
  });
  app.get('/v1/admin/locations/:loc/objects/:key/policies', async (req) => {
    const { loc, key } = locParam.extend({ key: objectKey }).parse(req.params);
    return { items: await listVersions(db, loc, key) };
  });
  app.post('/v1/admin/policies/:id/publish', async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    await publish(db, id, actorOf(req.headers));
    return { ok: true };
  });
  app.post('/v1/admin/policies/:id/simulations', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    return reply.status(202).send({ id: await requestSimulation(db, queue, id, actorOf(req.headers)) });
  });
  app.get('/v1/admin/simulations/:id', async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const s = (await db.query('SELECT id, policy_id, status, records_scanned, totals, examples, error, created_at, finished_at FROM simulations WHERE id=$1', [id])).rows[0];
    return s ?? Promise.reject(notFound(`simulation ${id}`));
  });

  /** Explain a decision without performing anything (for integrations and support). */
  app.post('/v1/admin/authorize', async (req) => {
    const b = z.object({ locationId: hlId, objectKey, userId: hlId, action: z.enum(ACTIONS), recordId: hlId.optional(), record: recordInput.optional() }).strict().parse(req.body);
    const user = await userCtx(db, b.locationId, b.userId);
    if (!user) throw notFound(`user ${b.userId}`);
    const p = (await getPublished(db, b.locationId, b.objectKey))?.doc ?? null;
    const current = b.recordId ? await hl.getRecord(b.locationId, b.objectKey, b.recordId) : null;
    if (b.recordId && !current) throw notFound(`record ${b.recordId}`);
    if (b.action === 'create') return decideWrite(p, user, 'create', b.record ?? {});
    if (b.action === 'update' && current) return decideWrite(p, user, 'update', b.record ?? {}, current);
    const target = current ?? { id: '', owner: b.record?.owner ?? [], followers: b.record?.followers ?? [], properties: b.record?.properties ?? {} };
    return decide(p, user, b.action, target);
  });

  app.get('/v1/admin/locations/:loc/decisions', async (req) => {
    const { loc } = locParam.parse(req.params);
    const q = z.object({ userId: hlId.optional(), allowed: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    const { rows } = await db.query(
      `SELECT id, object_key, record_id, user_id, action, allowed, rule_id, reason, policy_version, at FROM decisions
       WHERE location_id=$1 AND ($2::text IS NULL OR user_id=$2) AND ($3::boolean IS NULL OR allowed=$3) ORDER BY id DESC LIMIT $4`,
      [loc, q.userId ?? null, q.allowed === undefined ? null : q.allowed === 'true', q.limit]);
    return { items: rows };
  });
  app.get('/v1/admin/locations/:loc/audit', async (req) => {
    const { loc } = locParam.parse(req.params);
    return { items: (await db.query('SELECT id, action, actor, detail, at FROM audit_log WHERE location_id=$1 ORDER BY id DESC LIMIT 200', [loc])).rows };
  });

  if (config.HIGHLEVEL_MODE === 'sandbox') {
    app.post('/v1/sandbox/seed', async (req) => {
      const body = z.object({ records: z.number().int().min(1).max(20_000).default(200) }).parse(req.body ?? {});
      const seeded = await seedSandbox(db, body);
      // Demo convenience in sandbox only: one token per demo user.
      const tokens: Record<string, string> = {};
      for (const u of seeded.users) tokens[u] = (await createToken(db, seeded.locationId, u, 'sandbox demo', 'sandbox')).token;
      return { ...seeded, tokens };
    });
  }

  return app;
}
