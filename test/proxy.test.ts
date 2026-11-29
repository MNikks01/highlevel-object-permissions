import { describe, expect, it } from 'vitest';
import { decide } from '../src/policy/evaluate.js';
import { createRecordAs, deleteRecordAs, getRecordAs, listRecordsAs, updateRecordAs } from '../src/policy/proxy.js';
import { requestSimulation } from '../src/policy/simulate.js';
import { authenticate, createToken, getPublished, publish, revokeToken, saveDraft } from '../src/policy/store.js';
import { EXAMPLE_POLICY } from '../src/sandbox/seed.js';
import { fuzz } from '../scripts/fuzz.js';
import { KEY, LOC, setup } from './helpers.js';

async function all(t: Awaited<ReturnType<typeof setup>>, userId: string, limit = 7, maxScan = 1) {
  const ctx = await t.ctx(userId, maxScan);
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const page = await listRecordsAs(ctx, limit, cursor);
    ids.push(...page.items.map((x) => x.id));
    if (!page.nextCursor) return ids;
    cursor = page.nextCursor;
  }
  throw new Error('no end');
}

describe('enforcing proxy', () => {
  it('lists exactly the readable records, across pages and scan limits, without hidden fields', async () => {
    const t = await setup({ records: 260 });
    const recs = (await t.db.query<{ id: string; owner: string[]; properties: Record<string, unknown> }>('SELECT id, owner, followers, properties FROM sbx_records ORDER BY created_at, id')).rows;
    const policy = (await getPublished(t.db, LOC, KEY))!.doc;
    for (const u of ['u_alice', 'u_bob', 'u_admin']) {
      const user = (await t.ctx(u)).user;
      const expected = recs.filter((r) => decide(policy, user, 'read', { ...r, followers: [] }).allowed).map((r) => r.id);
      expect(await all(t, u)).toEqual(expected);
      expect(await all(t, u, 100, 10)).toEqual(expected);
    }
    const page = await listRecordsAs(await t.ctx('u_alice'), 50);
    expect(page.items.every((x) => !('commission' in x.properties))).toBe(true);
    const adminPage = await listRecordsAs(await t.ctx('u_admin'), 5);
    expect(adminPage.items.every((x) => 'commission' in x.properties)).toBe(true);
  });

  it('answers 404 for records the user may not read, so their existence does not leak', async () => {
    const t = await setup();
    const bobs = (await t.db.query<{ id: string }>("SELECT id FROM sbx_records WHERE owner = '{u_bob}' AND properties->>'region'='west' LIMIT 1")).rows[0]!.id;
    await expect(getRecordAs(await t.ctx('u_alice'), bobs)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(getRecordAs(await t.ctx('u_alice'), 'rec_does_not_exist')).rejects.toMatchObject({ httpStatus: 404 });
    expect((await getRecordAs(await t.ctx('u_bob'), bobs)).id).toBe(bobs);
  });

  it('enforces writes with the deciding rule, and records every decision', async () => {
    const t = await setup();
    const own = (await t.db.query<{ id: string }>("SELECT id FROM sbx_records WHERE owner='{u_alice}' AND properties->>'status'='open' LIMIT 1")).rows[0]!.id;
    const closed = (await t.db.query<{ id: string }>("SELECT id FROM sbx_records WHERE owner='{u_alice}' AND properties->>'status'='closed' LIMIT 1")).rows[0]!.id;
    const alice = await t.ctx('u_alice');
    expect((await updateRecordAs(alice, own, { properties: { asking_price: 1 } })).properties.asking_price).toBe(1);
    await expect(updateRecordAs(alice, closed, { properties: { asking_price: 1 } })).rejects.toMatchObject({ httpStatus: 403, details: { ruleId: 'closed-is-final' } });
    await expect(updateRecordAs(alice, own, { owner: ['u_bob'] })).rejects.toMatchObject({ httpStatus: 403 });
    await expect(deleteRecordAs(alice, closed)).rejects.toMatchObject({ httpStatus: 403 });
    await deleteRecordAs(alice, own);
    expect((await t.db.query('SELECT 1 FROM sbx_records WHERE id=$1', [own])).rows).toHaveLength(0);
    const log = (await t.db.query<{ action: string; allowed: boolean; rule_id: string | null }>("SELECT action, allowed, rule_id FROM decisions WHERE user_id='u_alice' AND record_id IS NOT NULL ORDER BY id")).rows;
    expect(log.filter((d) => d.action !== 'read')).toEqual([
      { action: 'update', allowed: true, rule_id: 'own-listings' }, { action: 'update', allowed: false, rule_id: 'closed-is-final' },
      { action: 'update', allowed: false, rule_id: null }, { action: 'delete', allowed: false, rule_id: 'closed-is-final' },
      { action: 'delete', allowed: true, rule_id: 'own-listings' },
    ]);
  });

  it('creates owned records under a policy that allows it; denies everything without a published policy', async () => {
    const t = await setup();
    const { id } = await saveDraft(t.db, LOC, KEY, { ...EXAMPLE_POLICY, readOnlyFields: [] }, 'test');
    await publish(t.db, id, 'test');
    const r = await createRecordAs(await t.ctx('u_alice'), { properties: { name: 'New', region: 'east', status: 'open' } });
    expect(r.owner).toEqual(['u_alice']);
    await expect(createRecordAs(await t.ctx('u_alice'), { owner: ['u_bob'] })).rejects.toMatchObject({ httpStatus: 403 });
    await t.db.query("UPDATE policies SET status='archived'");
    expect((await listRecordsAs(await t.ctx('u_admin'), 10)).items).toHaveLength(0);
  });

  it('publishes versions atomically and rolls back by publishing an older one', async () => {
    const t = await setup();
    const v1 = (await t.db.query<{ id: string }>('SELECT id FROM policies')).rows[0]!.id;
    const lockdown = await saveDraft(t.db, LOC, KEY, { rules: [{ id: 'admins-only', effect: 'allow', actions: ['read'], subject: { roles: ['admin'] } }] }, 'test');
    await publish(t.db, lockdown.id, 'test');
    expect((await getPublished(t.db, LOC, KEY))!.version).toBe(2);
    expect((await listRecordsAs(await t.ctx('u_alice'), 10)).items).toHaveLength(0);
    await publish(t.db, v1, 'test');
    expect((await getPublished(t.db, LOC, KEY))!.version).toBe(1);
    expect((await listRecordsAs(await t.ctx('u_alice'), 10)).items.length).toBeGreaterThan(0);
    await expect(saveDraft(t.db, LOC, KEY, { rules: [] }, 'test')).rejects.toBeTruthy();
  });

  it('simulates a draft: who gains and loses which access', async () => {
    const t = await setup({ records: 250 });
    const draft = await saveDraft(t.db, LOC, KEY, { ...EXAMPLE_POLICY, rules: EXAMPLE_POLICY.rules.filter((r) => r.id !== 'region-read') }, 'test');
    const simId = await requestSimulation(t.db, t.queue, draft.id, 'test');
    await t.drain();
    const s = (await t.db.query<{ status: string; records_scanned: number; totals: Record<string, number>; examples: { action: string; change: string }[] }>('SELECT * FROM simulations WHERE id=$1', [simId])).rows[0]!;
    expect(s.status).toBe('completed');
    expect(s.records_scanned).toBe(250);
    const policy = (await getPublished(t.db, LOC, KEY))!.doc;
    const recs = (await t.db.query<{ id: string; owner: string[]; properties: Record<string, unknown> }>('SELECT id, owner, properties FROM sbx_records')).rows;
    let lost = 0;
    for (const u of ['u_alice', 'u_bob', 'u_carol']) {
      const user = (await t.ctx(u)).user;
      for (const r of recs) if (decide(policy, user, 'read', { ...r, followers: [] }).ruleId === 'region-read') lost++;
    }
    expect(s.totals).toEqual({ 'read.lost': lost });
    expect(s.examples.every((e) => e.action === 'read' && e.change === 'lost')).toBe(true);
  });

  it('issues hashed tokens that can be revoked', async () => {
    const t = await setup();
    const { id, token } = await createToken(t.db, LOC, 'u_bob', 'cli', 'test');
    expect((await authenticate(t.db, token)).user.id).toBe('u_bob');
    expect((await t.db.query<{ token_hash: string }>('SELECT token_hash FROM api_tokens WHERE id=$1', [id])).rows[0]!.token_hash).not.toContain(token.slice(4, 20));
    await revokeToken(t.db, id, 'test');
    await expect(authenticate(t.db, token)).rejects.toMatchObject({ httpStatus: 401 });
    await expect(authenticate(t.db, 'pat_short')).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('randomized policies: every list is complete and leaks nothing', async () => {
    const r = await fuzz(15, 3);
    expect(r.violations).toEqual([]);
  });

  it('lists correctly while HighLevel fails 20% of reads (retried)', async () => {
    let s = 3;
    const t = await setup({ records: 230, faults: { rate: 0.2, random: () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31; } } });
    const ids = await all(t, 'u_alice', 25, 3);
    const policy = (await getPublished(t.db, LOC, KEY))!.doc;
    const user = (await t.ctx('u_alice')).user;
    const recs = (await t.db.query<{ id: string; owner: string[]; properties: Record<string, unknown> }>('SELECT id, owner, properties FROM sbx_records ORDER BY created_at, id')).rows;
    expect(ids).toEqual(recs.filter((x) => decide(policy, user, 'read', { ...x, followers: [] }).allowed).map((x) => x.id));
  });
});
