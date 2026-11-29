import type { Db } from '../db/index.js';
import type { PolicyDoc } from '../policy/schema.js';

export const DEMO = { locationId: 'loc_demo', objectKey: 'custom_objects.listing' };

const USERS = [
  { id: 'u_admin', name: 'Asha (admin)', role: 'admin', teams: ['leadership'], attrs: { region: 'all' } },
  { id: 'u_alice', name: 'Alice (agent, east)', role: 'user', teams: ['east'], attrs: { region: 'east' } },
  { id: 'u_bob', name: 'Bob (agent, west)', role: 'user', teams: ['west'], attrs: { region: 'west' } },
  { id: 'u_carol', name: 'Carol (agent, east)', role: 'user', teams: ['east'], attrs: { region: 'east' } },
];

/** A realistic starting policy: admins do anything; agents own their listings, read their region, can't touch closed ones or see commission. */
export const EXAMPLE_POLICY: PolicyDoc = {
  rules: [
    { id: 'admins-all', effect: 'allow', actions: ['read', 'create', 'update', 'delete'], subject: { roles: ['admin'] } },
    { id: 'own-listings', effect: 'allow', actions: ['read', 'update', 'delete'], record: [{ field: 'owner', op: 'contains', value: '$user.id' }] },
    { id: 'region-read', effect: 'allow', actions: ['read'], subject: { roles: ['user'] }, record: [{ field: 'properties.region', op: 'eq', value: '$user.attrs.region' }] },
    { id: 'agents-create-own', effect: 'allow', actions: ['create'], subject: { roles: ['user'] }, record: [{ field: 'owner', op: 'contains', value: '$user.id' }] },
    { id: 'closed-is-final', effect: 'deny', actions: ['update', 'delete'], subject: { roles: ['user'] }, record: [{ field: 'properties.status', op: 'eq', value: 'closed' }] },
  ],
  hiddenFields: [{ fields: ['properties.commission'], except: { roles: ['admin'] } }],
  readOnlyFields: [{ fields: ['owner'], except: { roles: ['admin'] } }],
};

/** Replaces the sandbox sub-account: four users, `records` listings, and the example policy published as version 1. */
export async function seedSandbox(db: Db, o: { records: number }) {
  const { locationId: loc, objectKey: key } = DEMO;
  let s = 7;
  const r = () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31; };
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  await db.tx(async (q) => {
    for (const t of ['decisions', 'simulations']) await q.query(t === 'simulations' ? 'DELETE FROM simulations WHERE policy_id IN (SELECT id FROM policies WHERE location_id=$1)' : `DELETE FROM ${t} WHERE location_id=$1`, [loc]);
    for (const t of ['api_tokens', 'policies', 'users', 'sbx_records', 'sbx_users']) await q.query(`DELETE FROM ${t} WHERE location_id=$1`, [loc]);
    for (const u of USERS) {
      await q.query('INSERT INTO sbx_users (location_id, id, name, role) VALUES ($1,$2,$3,$4)', [loc, u.id, u.name, u.role]);
      await q.query('INSERT INTO users (location_id, user_id, name, role, teams, attrs, synced_at) VALUES ($1,$2,$3,$4,$5,$6,now())', [loc, u.id, u.name, u.role, u.teams, JSON.stringify(u.attrs)]);
    }
    const agents = USERS.filter((u) => u.role === 'user');
    for (let i = 1; i <= o.records; i++) {
      const owner = pick(agents);
      const region = r() < 0.75 ? owner.attrs.region : pick(['east', 'west']);
      await q.query('INSERT INTO sbx_records (location_id, object_key, id, owner, properties, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [loc, key, `rec_${String(i).padStart(5, '0')}`, [owner.id],
        JSON.stringify({ name: `${pick(['Maple', 'Cedar', 'Harbor', 'Summit'])} ${pick(['Court', 'Lane', 'View'])} #${i}`, region, status: r() < 0.25 ? 'closed' : 'open', asking_price: 200_000 + Math.floor(r() * 800_000), commission: 0.02 + Math.round(r() * 30) / 1000 }),
        new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60_000)]);
    }
    await q.query("INSERT INTO policies (id, location_id, object_key, version, doc, status, created_by, published_at) VALUES (gen_random_uuid(),$1,$2,1,$3,'published','seed',now())", [loc, key, JSON.stringify(EXAMPLE_POLICY)]);
  });
  return { ...DEMO, users: USERS.map((u) => u.id), records: o.records };
}
