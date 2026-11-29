import { pino } from 'pino';
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient, type Faults } from '../src/highlevel/sandbox.js';
import { buildHandlers } from '../src/jobs/handlers.js';
import { JobQueue } from '../src/jobs/queue.js';
import { Worker } from '../src/jobs/worker.js';
import type { ProxyCtx } from '../src/policy/proxy.js';
import { userCtx } from '../src/policy/store.js';
import { withReadRetries } from '../src/retry.js';
import { DEMO, seedSandbox } from '../src/sandbox/seed.js';

export const log = pino({ level: 'silent' });
export const { locationId: LOC, objectKey: KEY } = DEMO;

export async function setup(o: { faults?: Faults; records?: number } = {}) {
  const db = createDb('memory://');
  await migrate(db);
  const hl = withReadRetries(new SandboxClient(db, o.faults), { retries: 3, baseMs: 1 });
  const queue = new JobQueue(db, { leaseSeconds: 30, maxAttempts: 5, backoffBaseMs: 1, backoffCapMs: 1 });
  const worker = new Worker(queue, buildHandlers({ db, hl, queue }), log, { concurrency: 1, leaseSeconds: 30 });
  const drain = async () => { for (let i = 0; i < 1000; i++) { await db.query("UPDATE jobs SET run_at=now() WHERE status='queued'"); if (!(await worker.tick())) return; } throw new Error('queue did not drain'); };
  await seedSandbox(db, { records: o.records ?? 60 });
  const ctx = async (userId: string, maxScanPages = 10): Promise<ProxyCtx> => ({ db, hl, locationId: LOC, objectKey: KEY, user: (await userCtx(db, LOC, userId))!, maxScanPages });
  return { db, hl, queue, worker, drain, ctx };
}
