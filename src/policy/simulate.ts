import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { LeaseLostError, RemoteError, TerminalError, conflict, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { Job, JobQueue } from '../jobs/queue.js';
import { StopRequested, type JobContext } from '../jobs/worker.js';
import { decide, type UserCtx } from './evaluate.js';
import type { Action, PolicyDoc } from './schema.js';
import { getPublished } from './store.js';

const PAGE = 100;
const ACTIONS: Action[] = ['read', 'update', 'delete'];
const MAX_EXAMPLES = 25;

export async function requestSimulation(db: Db, queue: JobQueue, policyId: string, actor: string) {
  const p = (await db.query<{ status: string }>('SELECT status FROM policies WHERE id=$1', [policyId])).rows[0];
  if (!p) throw notFound(`policy ${policyId}`);
  if (p.status === 'published') throw conflict('this version is already published; simulate a draft');
  const id = randomUUID();
  await db.tx(async (q) => {
    await q.query("INSERT INTO simulations (id, policy_id, status, created_by) VALUES ($1,$2,'queued',$3)", [id, policyId, actor]);
    await queue.enqueue(q, 'policy.simulate', { simulationId: id }, `simulate:${id}`);
  });
  return id;
}

/**
 * For every record and every user: would read, update or delete change from the published policy to
 * this draft? Pages are checkpointed with their totals in one transaction, fenced on the lease, so a
 * retried or resumed simulation never double-counts.
 */
export async function runSimulation(deps: { db: Db; hl: HighLevelClient; queue: JobQueue }, simulationId: string, job: Job, ctx: JobContext) {
  const { db, hl, queue } = deps;
  const sim = (await db.query<{ policy_id: string; status: string; page: number; records_scanned: number; totals: Record<string, number>; examples: unknown[] }>(
    'SELECT policy_id, status, page, records_scanned, totals, examples FROM simulations WHERE id=$1', [simulationId])).rows[0];
  if (!sim) throw new TerminalError(`simulation ${simulationId} not found`);
  if (!['queued', 'running'].includes(sim.status)) return;
  const pol = (await db.query<{ location_id: string; object_key: string; doc: PolicyDoc }>('SELECT location_id, object_key, doc FROM policies WHERE id=$1', [sim.policy_id])).rows[0]!;
  const current = (await getPublished(db, pol.location_id, pol.object_key))?.doc ?? null;
  const users = (await db.query<{ user_id: string; role: string; teams: string[]; attrs: Record<string, unknown> }>(
    'SELECT user_id, role, teams, attrs FROM users WHERE location_id=$1 ORDER BY user_id', [pol.location_id])).rows
    .map((u): UserCtx => ({ id: u.user_id, role: u.role, teams: u.teams, attrs: u.attrs }));
  await db.query("UPDATE simulations SET status='running' WHERE id=$1 AND status='queued'", [simulationId]);

  let { page, records_scanned: scanned } = sim;
  const totals = { ...sim.totals };
  const examples = [...sim.examples];
  for (;;) {
    if (ctx.stopping()) throw new StopRequested();
    let records;
    try {
      ({ records } = await hl.searchRecords(pol.location_id, pol.object_key, page, PAGE));
    } catch (err) {
      if (err instanceof RemoteError && (err.fatal || err.status === 404)) throw new TerminalError(`object ${pol.object_key} is not accessible: ${err.message}`);
      throw err;
    }
    for (const rec of records) for (const u of users) for (const a of ACTIONS) {
      const before = decide(current, u, a, rec).allowed;
      const after = decide(pol.doc, u, a, rec);
      if (before === after.allowed) continue;
      const change = after.allowed ? 'gained' : 'lost';
      totals[`${a}.${change}`] = (totals[`${a}.${change}`] ?? 0) + 1;
      if (examples.length < MAX_EXAMPLES) examples.push({ userId: u.id, recordId: rec.id, action: a, change, reason: after.reason });
    }
    scanned += records.length;
    const done = records.length < PAGE;
    await db.tx(async (q) => {
      const own = await q.query("SELECT 1 FROM jobs WHERE id=$1 AND locked_by=$2 AND status='running' FOR UPDATE", [job.id, ctx.workerId]);
      if (!own.rows.length) throw new LeaseLostError(job.id);
      await q.query(`UPDATE simulations SET page=$2, records_scanned=$3, totals=$4, examples=$5, status=$6, finished_at=CASE WHEN $6='completed' THEN now() END WHERE id=$1`,
        [simulationId, page + 1, scanned, JSON.stringify(totals), JSON.stringify(examples), done ? 'completed' : 'running']);
      await queue.resetAttempts(q, job.id, ctx.workerId);
    });
    if (done) return;
    page++;
    await ctx.checkLease();
  }
}

export async function failSimulation(db: Db, simulationId: string, error: string) {
  await db.query("UPDATE simulations SET status='failed', error=$2, finished_at=now() WHERE id=$1 AND status IN ('queued','running')", [simulationId, error]);
}
