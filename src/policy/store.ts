import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../db/index.js';
import { AppError, conflict, notFound } from '../errors.js';
import type { HighLevelClient } from '../highlevel/types.js';
import { policyPublishes } from '../obs/metrics.js';
import type { UserCtx } from './evaluate.js';
import { policyDoc, type PolicyDoc } from './schema.js';

export async function audit(q: Queryable, locationId: string | null, action: string, actor: string, detail: unknown = {}) {
  await q.query('INSERT INTO audit_log (location_id, action, actor, detail) VALUES ($1,$2,$3,$4)', [locationId, action, actor, JSON.stringify(detail)]);
}

/** Saves a new draft version. Versions are immutable: editing means saving another draft. */
export async function saveDraft(db: Db, locationId: string, objectKey: string, rawDoc: unknown, actor: string) {
  const doc = policyDoc.parse(rawDoc);
  const id = randomUUID();
  try {
    return await db.tx(async (q) => {
      const { rows } = await q.query<{ v: number }>('SELECT coalesce(max(version), 0)::int + 1 AS v FROM policies WHERE location_id=$1 AND object_key=$2', [locationId, objectKey]);
      const version = Number(rows[0]!.v);
      await q.query("INSERT INTO policies (id, location_id, object_key, version, doc, status, created_by) VALUES ($1,$2,$3,$4,$5,'draft',$6)",
        [id, locationId, objectKey, version, JSON.stringify(doc), actor]);
      await audit(q, locationId, 'policy.draft_saved', actor, { objectKey, version, rules: doc.rules.length });
      return { id, version };
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw conflict('another draft was saved at the same moment; retry');
    throw err;
  }
}

/** Publishes a version (draft or an older one, which is how rollback works). Atomic swap. */
export async function publish(db: Db, policyId: string, actor: string) {
  await db.tx(async (q) => {
    const p = (await q.query<{ location_id: string; object_key: string; version: number; status: string }>('SELECT location_id, object_key, version, status FROM policies WHERE id=$1 FOR UPDATE', [policyId])).rows[0];
    if (!p) throw notFound(`policy ${policyId}`);
    if (p.status === 'published') return;
    await q.query("UPDATE policies SET status='archived' WHERE location_id=$1 AND object_key=$2 AND status='published'", [p.location_id, p.object_key]);
    await q.query("UPDATE policies SET status='published', published_at=now() WHERE id=$1", [policyId]);
    await audit(q, p.location_id, 'policy.published', actor, { objectKey: p.object_key, version: p.version, from: p.status });
  });
  policyPublishes.inc();
}

export async function getPublished(db: Queryable, locationId: string, objectKey: string): Promise<{ doc: PolicyDoc; version: number } | null> {
  const r = (await db.query<{ doc: PolicyDoc; version: number }>("SELECT doc, version FROM policies WHERE location_id=$1 AND object_key=$2 AND status='published'", [locationId, objectKey])).rows[0];
  return r ? { doc: r.doc, version: Number(r.version) } : null;
}

export async function listVersions(db: Db, locationId: string, objectKey: string) {
  return (await db.query('SELECT id, version, status, created_by, created_at, published_at, doc FROM policies WHERE location_id=$1 AND object_key=$2 ORDER BY version DESC', [locationId, objectKey])).rows;
}

/** Pulls users and their HighLevel role. Admin-set teams and attributes are kept. */
export async function syncUsers(db: Db, hl: HighLevelClient, locationId: string, actor: string) {
  const users = await hl.listUsers(locationId);
  await db.tx(async (q) => {
    for (const u of users) {
      await q.query(
        `INSERT INTO users (location_id, user_id, name, role, synced_at) VALUES ($1,$2,$3,$4,now())
         ON CONFLICT (location_id, user_id) DO UPDATE SET name=$3, role=$4, synced_at=now()`, [locationId, u.id, u.name, u.role]);
    }
    await audit(q, locationId, 'users.synced', actor, { users: users.length });
  });
  return users.length;
}

export async function setUserAttributes(db: Db, locationId: string, userId: string, input: { teams?: string[]; attrs?: Record<string, unknown> }, actor: string) {
  const { rows } = await db.query('UPDATE users SET teams=coalesce($3, teams), attrs=coalesce($4, attrs) WHERE location_id=$1 AND user_id=$2 RETURNING user_id',
    [locationId, userId, input.teams ?? null, input.attrs ? JSON.stringify(input.attrs) : null]);
  if (!rows.length) throw notFound(`user ${userId} (sync users first)`);
  await audit(db, locationId, 'user.attributes_set', actor, { userId, ...input });
}

export async function userCtx(db: Queryable, locationId: string, userId: string): Promise<UserCtx | null> {
  const u = (await db.query<{ role: string; teams: string[]; attrs: Record<string, unknown> }>('SELECT role, teams, attrs FROM users WHERE location_id=$1 AND user_id=$2', [locationId, userId])).rows[0];
  return u ? { id: userId, role: u.role, teams: u.teams, attrs: u.attrs } : null;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Issues a personal token; the plaintext is returned once and never stored. */
export async function createToken(db: Db, locationId: string, userId: string, label: string | undefined, actor: string) {
  if (!(await userCtx(db, locationId, userId))) throw notFound(`user ${userId} (sync users first)`);
  const token = `pat_${randomBytes(32).toString('base64url')}`;
  const id = randomUUID();
  await db.query('INSERT INTO api_tokens (id, location_id, user_id, token_hash, label) VALUES ($1,$2,$3,$4,$5)', [id, locationId, userId, sha256(token), label ?? null]);
  await audit(db, locationId, 'token.created', actor, { tokenId: id, userId });
  return { id, token };
}

export async function revokeToken(db: Db, tokenId: string, actor: string) {
  const { rows } = await db.query<{ location_id: string }>('UPDATE api_tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING location_id', [tokenId]);
  if (!rows[0]) throw notFound(`active token ${tokenId}`);
  await audit(db, rows[0].location_id, 'token.revoked', actor, { tokenId });
}

/** Resolves a bearer token to its sub-account and user. Hash lookup only; unknown and revoked tokens look the same. */
export async function authenticate(db: Db, raw: string): Promise<{ locationId: string; user: UserCtx }> {
  if (!/^pat_[A-Za-z0-9_-]{43}$/.test(raw)) throw new AppError('invalid token', 401, 'unauthorized');
  const t = (await db.query<{ id: string; location_id: string; user_id: string }>('SELECT id, location_id, user_id FROM api_tokens WHERE token_hash=$1 AND revoked_at IS NULL', [sha256(raw)])).rows[0];
  if (!t) throw new AppError('invalid token', 401, 'unauthorized');
  const user = await userCtx(db, t.location_id, t.user_id);
  if (!user) throw new AppError('invalid token', 401, 'unauthorized');
  await db.query('UPDATE api_tokens SET last_used_at=now() WHERE id=$1', [t.id]);
  return { locationId: t.location_id, user };
}
