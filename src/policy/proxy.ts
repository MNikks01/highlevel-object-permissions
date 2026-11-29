import type { Db } from '../db/index.js';
import { AppError, notFound } from '../errors.js';
import type { HighLevelClient, ObjRecord, RecordInput } from '../highlevel/types.js';
import { decisionDuration, decisionsTotal, listScanned } from '../obs/metrics.js';
import { decide, decideWrite, mask, type Decision, type UserCtx } from './evaluate.js';
import type { Action, PolicyDoc } from './schema.js';
import { getPublished } from './store.js';

export interface ProxyCtx { db: Db; hl: HighLevelClient; locationId: string; objectKey: string; user: UserCtx; maxScanPages: number }

const PAGE = 100;

async function policyOf(ctx: ProxyCtx) {
  return getPublished(ctx.db, ctx.locationId, ctx.objectKey);
}

async function record(ctx: ProxyCtx, p: { version: number } | null, action: Action, recordId: string | null, d: Decision) {
  decisionsTotal.inc({ action, allowed: String(d.allowed) });
  await ctx.db.query('INSERT INTO decisions (location_id, object_key, record_id, user_id, action, allowed, rule_id, reason, policy_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [ctx.locationId, ctx.objectKey, recordId, ctx.user.id, action, d.allowed, d.ruleId, d.reason, p?.version ?? null]);
}

const forbidden = (d: Decision) => new AppError(d.reason, 403, 'forbidden', { ruleId: d.ruleId });

/** Not readable means "not found": the caller cannot learn that a record exists. */
async function readable(ctx: ProxyCtx, id: string): Promise<{ rec: ObjRecord; p: { doc: PolicyDoc; version: number } }> {
  const timer = decisionDuration.startTimer();
  const [p, rec] = await Promise.all([policyOf(ctx), ctx.hl.getRecord(ctx.locationId, ctx.objectKey, id)]);
  if (!rec) throw notFound(`record ${id}`);
  const d = decide(p?.doc ?? null, ctx.user, 'read', rec);
  timer();
  await record(ctx, p, 'read', id, d);
  if (!d.allowed || !p) throw notFound(`record ${id}`);
  return { rec, p };
}

export async function getRecordAs(ctx: ProxyCtx, id: string) {
  const { rec, p } = await readable(ctx, id);
  return mask(p.doc, ctx.user, rec);
}

/** cursor = upstream page and offset of the next record to examine. */
const enc = (c: { p: number; o: number }) => Buffer.from(JSON.stringify(c)).toString('base64url');
function dec(s: string | undefined): { p: number; o: number } {
  if (!s) return { p: 1, o: 0 };
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString()) as { p: unknown; o: unknown };
    if (Number.isInteger(c.p) && Number.isInteger(c.o) && (c.p as number) >= 1 && (c.o as number) >= 0 && (c.o as number) < PAGE) return c as { p: number; o: number };
  } catch { /* fall through */ }
  throw new AppError('invalid cursor', 400, 'bad_request');
}

/**
 * Lists only records the user may read, masked. HighLevel's search cannot express these rules, so
 * this filters upstream pages and scans at most `maxScanPages` per call; a short page with a cursor
 * means "keep going", a null cursor means the end.
 * shortcut: post-filtering costs upstream reads for users who can see few records; push simple rules (owner) into the search query when HighLevel's search supports them.
 */
export async function listRecordsAs(ctx: ProxyCtx, limit: number, cursor?: string) {
  const p = await policyOf(ctx);
  let { p: page, o: offset } = dec(cursor);
  const items: ObjRecord[] = [];
  let scanned = 0;
  let examined = 0;
  let next: { p: number; o: number } | null = null;
  while (scanned < ctx.maxScanPages) {
    const { records } = await ctx.hl.searchRecords(ctx.locationId, ctx.objectKey, page, PAGE);
    scanned++;
    let i = offset;
    for (; i < records.length && items.length < limit; i++) {
      examined++;
      const rec = records[i]!;
      if (p && decide(p.doc, ctx.user, 'read', rec).allowed) items.push(mask(p.doc, ctx.user, rec));
    }
    if (items.length >= limit) { next = i < records.length ? { p: page, o: i } : records.length === PAGE ? { p: page + 1, o: 0 } : null; break; }
    if (records.length < PAGE) { next = null; break; }
    page++;
    offset = 0;
    next = { p: page, o: 0 };
  }
  listScanned.observe(scanned);
  await record(ctx, p, 'read', null, { allowed: true, ruleId: null, reason: `list: ${items.length} of ${examined} examined records readable` });
  return { items, nextCursor: next ? enc(next) : null, upstreamPagesScanned: scanned };
}

export async function createRecordAs(ctx: ProxyCtx, input: RecordInput) {
  const p = await policyOf(ctx);
  // HighLevel would create an unowned record; default to the caller so "own records" rules work.
  const full: RecordInput = { ...input, owner: input.owner ?? [ctx.user.id] };
  const d = decideWrite(p?.doc ?? null, ctx.user, 'create', full);
  await record(ctx, p, 'create', null, d);
  if (!d.allowed) throw forbidden(d);
  const rec = await ctx.hl.createRecord(ctx.locationId, ctx.objectKey, full);
  return mask(p!.doc, ctx.user, rec);
}

export async function updateRecordAs(ctx: ProxyCtx, id: string, input: RecordInput) {
  const { rec, p } = await readable(ctx, id);
  const d = decideWrite(p.doc, ctx.user, 'update', input, rec);
  await record(ctx, p, 'update', id, d);
  if (!d.allowed) throw forbidden(d);
  // shortcut: read-check-write is not atomic against HighLevel (no conditional update); a concurrent edit between the read and the write is not re-checked.
  return mask(p.doc, ctx.user, await ctx.hl.updateRecord(ctx.locationId, ctx.objectKey, id, input));
}

export async function deleteRecordAs(ctx: ProxyCtx, id: string) {
  const { rec, p } = await readable(ctx, id);
  const d = decide(p.doc, ctx.user, 'delete', rec);
  await record(ctx, p, 'delete', id, d);
  if (!d.allowed) throw forbidden(d);
  await ctx.hl.deleteRecord(ctx.locationId, ctx.objectKey, id);
}
