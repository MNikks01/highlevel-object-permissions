/**
 * Randomized check of the enforcing proxy against brute force. For random policies, records and users:
 * paging through the list (random page sizes, scan limits) must return exactly the records `decide`
 * allows, in order, without duplicates and without hidden fields; a single-record read must agree.
 * Usage: npm run fuzz -- <iterations=200>
 */
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { SandboxClient } from '../src/highlevel/sandbox.js';
import { decide, mask, type UserCtx } from '../src/policy/evaluate.js';
import { getRecordAs, listRecordsAs } from '../src/policy/proxy.js';
import { policyDoc, type PolicyDoc, type Rule } from '../src/policy/schema.js';

export async function fuzz(iterations: number, seed = 1) {
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31; };
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const db = createDb('memory://');
  await migrate(db);
  const hl = new SandboxClient(db);
  const violations: string[] = [];
  const USERS = ['u1', 'u2', 'u3', 'u4'];
  const conds = () => pick([
    [{ field: 'owner', op: 'contains', value: '$user.id' }],
    [{ field: 'properties.region', op: 'in', value: '$user.teams' }],
    [{ field: 'properties.status', op: 'eq', value: pick(['open', 'closed']) }],
    [{ field: 'properties.tags', op: 'contains', value: pick(['vip', 'new']) }],
    [{ field: 'properties.score', op: 'not_exists' }],
    [{ field: 'followers', op: 'contains', value: '$user.id' }, { field: 'properties.status', op: 'neq', value: 'closed' }],
    undefined,
  ]);

  for (let it = 0; it < iterations; it++) {
    const loc = `loc_${it}`;
    const n = 1 + Math.floor(r() * 260);
    const users: UserCtx[] = USERS.map((id) => ({ id, role: pick(['admin', 'user', 'user']), teams: [pick(['east', 'west', 'north'])], attrs: {} }));
    const rules: Rule[] = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => ({
      id: `r${i}`, effect: r() < 0.3 ? 'deny' : 'allow', actions: ['read'],
      ...(r() < 0.4 ? { subject: { roles: [pick(['admin', 'user'])] } } : {}),
      ...((): { record?: Rule['record'] } => { const c = conds(); return c ? { record: c as Rule['record'] } : {}; })(),
    }));
    const doc: PolicyDoc = policyDoc.parse({ rules, hiddenFields: r() < 0.5 ? [{ fields: ['properties.secret'], except: { roles: ['admin'] } }] : [] });
    for (let i = 0; i < n; i++) {
      await db.query('INSERT INTO sbx_records (location_id, object_key, id, owner, followers, properties, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [loc, 'obj', `x${i}`,
        [pick(USERS)], r() < 0.3 ? [pick(USERS)] : [], JSON.stringify({ region: pick(['east', 'west', 'north']), status: pick(['open', 'closed']), tags: r() < 0.5 ? [pick(['vip', 'new'])] : [], secret: i, ...(r() < 0.3 ? { score: 1 } : {}) }),
        new Date(1_700_000_000_000 + i * 1000)]);
    }
    for (const u of users) await db.query('INSERT INTO users (location_id, user_id, role, teams) VALUES ($1,$2,$3,$4)', [loc, u.id, u.role, u.teams]);
    await db.query("INSERT INTO policies (id, location_id, object_key, version, doc, status, created_by) VALUES (gen_random_uuid(),$1,'obj',1,$2,'published','fuzz')", [loc, JSON.stringify(doc)]);
    const recs = (await hl.searchRecords(loc, 'obj', 1, 10_000)).records;

    for (const u of users) {
      const ctx = { db, hl, locationId: loc, objectKey: 'obj', user: u, maxScanPages: 1 + Math.floor(r() * 3) };
      const expected = recs.filter((x) => decide(doc, u, 'read', x).allowed);
      const got: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 500; guard++) {
        const page = await listRecordsAs(ctx, 1 + Math.floor(r() * 40), cursor);
        for (const x of page.items) {
          got.push(x.id);
          const want = mask(doc, u, recs.find((y) => y.id === x.id)!);
          if (JSON.stringify(x.properties) !== JSON.stringify(want.properties)) violations.push(`${loc}/${u.id}: ${x.id} not masked as expected`);
        }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      if (got.join() !== expected.map((x) => x.id).join()) violations.push(`${loc}/${u.id}: list returned ${got.length}, expected ${expected.length}`);
      const probe = pick(recs);
      const ok = await getRecordAs(ctx, probe.id).then(() => true, () => false);
      if (ok !== decide(doc, u, 'read', probe).allowed) violations.push(`${loc}/${u.id}: get ${probe.id} disagreed with decide`);
    }
  }
  await db.close();
  return { iterations, violations };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const n = Number(process.argv[2] ?? 200);
  const started = Date.now();
  const res = await fuzz(n, 42);
  console.log(JSON.stringify({ iterations: n, seconds: Math.round((Date.now() - started) / 100) / 10, violations: res.violations.slice(0, 20), violationCount: res.violations.length }, null, 2));
  if (res.violations.length) { console.error('VIOLATIONS FOUND'); process.exit(1); }
  console.log('fuzz OK');
}
