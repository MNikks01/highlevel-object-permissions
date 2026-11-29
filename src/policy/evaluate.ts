import type { ObjRecord, RecordInput } from '../highlevel/types.js';
import type { Action, Condition, PolicyDoc, Subject } from './schema.js';

export interface UserCtx { id: string; role: string; teams: string[]; attrs: Record<string, unknown> }

export interface Decision { allowed: boolean; ruleId: string | null; reason: string }

type Rec = Pick<ObjRecord, 'id' | 'owner' | 'followers' | 'properties'> & { createdAt?: string; updatedAt?: string };

/** Reads owner, followers, id, timestamps or properties.<key>; property keys may themselves contain dots. */
export function fieldValue(rec: Rec, path: string): unknown {
  if (!path.startsWith('properties.')) return (rec as Record<string, unknown>)[path];
  const key = path.slice('properties.'.length);
  if (key in rec.properties) return rec.properties[key];
  return key.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), rec.properties);
}

function resolve(v: unknown, user: UserCtx): unknown {
  if (Array.isArray(v)) return v.map((x) => resolve(x, user));
  if (typeof v !== 'string' || !v.startsWith('$user.')) return v;
  const path = v.slice(6);
  if (path === 'id') return user.id;
  if (path === 'role') return user.role;
  if (path === 'teams') return user.teams;
  if (path.startsWith('attrs.')) return user.attrs[path.slice(6)] ?? null;
  return null; // unknown reference never matches anything meaningful
}

const same = (a: unknown, b: unknown) => a === b || (a != null && b != null && JSON.stringify(a) === JSON.stringify(b));
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

export function condHolds(c: Condition, rec: Rec, user: UserCtx): boolean {
  const actual = fieldValue(rec, c.field);
  const want = resolve(c.value, user);
  switch (c.op) {
    case 'exists': return !empty(actual);
    case 'not_exists': return empty(actual);
    case 'eq': return Array.isArray(want) ? false : same(actual, want);
    case 'neq': return !same(actual, want);
    // Any element of the record's value is one of the wanted values.
    case 'in': { const w = asList(want); return asList(actual).some((a) => w.some((x) => same(a, x))); }
    case 'not_in': { const w = asList(want); return !asList(actual).some((a) => w.some((x) => same(a, x))); }
    // The record's (list) value holds the wanted value, or any of them.
    case 'contains': { const a = asList(actual); return asList(want).some((x) => a.some((y) => same(x, y))); }
  }
}

export function subjectMatches(s: Subject | undefined, user: UserCtx): boolean {
  if (!s) return true;
  if (s.roles && !s.roles.includes(user.role)) return false;
  if (s.teams && !s.teams.some((t) => user.teams.includes(t))) return false;
  if (s.userIds && !s.userIds.includes(user.id)) return false;
  return true;
}

/** Default deny; any matching deny rule wins over every allow rule. */
export function decide(policy: PolicyDoc | null, user: UserCtx, action: Action, rec: Rec): Decision {
  if (!policy) return { allowed: false, ruleId: null, reason: 'no published policy for this object' };
  let allow: string | null = null;
  for (const r of policy.rules) {
    if (!r.actions.includes(action) || !subjectMatches(r.subject, user)) continue;
    if (!(r.record ?? []).every((c) => condHolds(c, rec, user))) continue;
    if (r.effect === 'deny') return { allowed: false, ruleId: r.id, reason: `denied by rule "${r.id}"` };
    allow ??= r.id;
  }
  return allow ? { allowed: true, ruleId: allow, reason: `allowed by rule "${allow}"` } : { allowed: false, ruleId: null, reason: `no rule allows ${action}` };
}

const fieldsFor = (groups: PolicyDoc['hiddenFields'], user: UserCtx) => new Set(groups.filter((g) => !subjectMatches(g.except, user)).flatMap((g) => g.fields));

/** The record as this user may see it: hidden fields removed. */
export function mask(policy: PolicyDoc, user: UserCtx, rec: ObjRecord): ObjRecord {
  const hidden = fieldsFor(policy.hiddenFields, user);
  if (!hidden.size) return rec;
  const properties = Object.fromEntries(Object.entries(rec.properties).filter(([k]) => !hidden.has(`properties.${k}`)));
  return { ...rec, properties, ...(hidden.has('owner') ? { owner: [] } : {}), ...(hidden.has('followers') ? { followers: [] } : {}) };
}

/** Field paths an input would change compared with the current record (all given ones on create). */
export function changedFields(input: RecordInput, before?: Rec): string[] {
  const out: string[] = [];
  if (input.owner && (!before || !same([...input.owner].sort(), [...before.owner].sort()))) out.push('owner');
  if (input.followers && (!before || !same([...input.followers].sort(), [...before.followers].sort()))) out.push('followers');
  for (const [k, v] of Object.entries(input.properties ?? {})) if (!before || !same(before.properties[k], v)) out.push(`properties.${k}`);
  return out;
}

export const applyInput = (before: Rec, input: RecordInput): Rec => ({
  ...before, owner: input.owner ?? before.owner, followers: input.followers ?? before.followers, properties: { ...before.properties, ...(input.properties ?? {}) },
});

/**
 * A write is allowed only if:
 * 1. the action is allowed on the record as it is now (update/delete) or as it will be (create);
 * 2. for update, the record is still in scope afterwards (no moving a record out of your reach);
 * 3. it changes no hidden and no read-only field.
 */
export function decideWrite(policy: PolicyDoc | null, user: UserCtx, action: 'create' | 'update', input: RecordInput, before?: Rec): Decision {
  const after = before ? applyInput(before, input) : { id: '', owner: input.owner ?? [], followers: input.followers ?? [], properties: input.properties ?? {} };
  if (before) {
    const d = decide(policy, user, 'update', before);
    if (!d.allowed) return d;
  }
  const d = decide(policy, user, action, after);
  if (!d.allowed) return before ? { ...d, reason: `${d.reason} for the record after this change` } : d;
  const changed = changedFields(input, before);
  const locked = [...fieldsFor(policy!.hiddenFields, user), ...fieldsFor(policy!.readOnlyFields, user)];
  const blocked = changed.filter((f) => locked.includes(f));
  if (blocked.length) return { allowed: false, ruleId: null, reason: `not allowed to change ${blocked.join(', ')}` };
  return d;
}
