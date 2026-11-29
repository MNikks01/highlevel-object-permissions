import { describe, expect, it } from 'vitest';
import { condHolds, decide, decideWrite, fieldValue, mask, type UserCtx } from '../src/policy/evaluate.js';
import { policyDoc } from '../src/policy/schema.js';
import { EXAMPLE_POLICY } from '../src/sandbox/seed.js';

const alice: UserCtx = { id: 'u_alice', role: 'user', teams: ['east'], attrs: { region: 'east' } };
const bob: UserCtx = { id: 'u_bob', role: 'user', teams: ['west'], attrs: { region: 'west' } };
const admin: UserCtx = { id: 'u_admin', role: 'admin', teams: [], attrs: {} };
const rec = (o: Partial<{ owner: string[]; region: string; status: string }> = {}) => ({
  id: 'r1', owner: o.owner ?? ['u_alice'], followers: [], properties: { name: 'A', region: o.region ?? 'east', status: o.status ?? 'open', commission: 0.03, 'list.option_a': 'x' },
});

describe('policy evaluation', () => {
  it('is default-deny without a policy or a matching rule', () => {
    expect(decide(null, alice, 'read', rec())).toMatchObject({ allowed: false, reason: 'no published policy for this object' });
    expect(decide(EXAMPLE_POLICY, bob, 'delete', rec())).toMatchObject({ allowed: false, ruleId: null });
  });

  it('allows owners, region readers and admins, and names the rule', () => {
    expect(decide(EXAMPLE_POLICY, alice, 'update', rec())).toMatchObject({ allowed: true, ruleId: 'own-listings' });
    expect(decide(EXAMPLE_POLICY, alice, 'read', rec({ owner: ['u_carol'] }))).toMatchObject({ allowed: true, ruleId: 'region-read' });
    expect(decide(EXAMPLE_POLICY, bob, 'read', rec())).toMatchObject({ allowed: false });
    expect(decide(EXAMPLE_POLICY, admin, 'delete', rec({ status: 'closed' }))).toMatchObject({ allowed: true, ruleId: 'admins-all' });
  });

  it('lets a deny rule override every allow', () => {
    expect(decide(EXAMPLE_POLICY, alice, 'update', rec({ status: 'closed' }))).toMatchObject({ allowed: false, ruleId: 'closed-is-final' });
    expect(decide(EXAMPLE_POLICY, alice, 'read', rec({ status: 'closed' })).allowed).toBe(true);
  });

  it('blocks moving a record out of reach and changing read-only or hidden fields', () => {
    expect(decideWrite(EXAMPLE_POLICY, alice, 'update', { owner: ['u_bob'] }, rec())).toMatchObject({ allowed: false });
    expect(decideWrite(EXAMPLE_POLICY, alice, 'update', { properties: { commission: 0.5 } }, rec())).toMatchObject({ allowed: false, reason: 'not allowed to change properties.commission' });
    expect(decideWrite(EXAMPLE_POLICY, alice, 'update', { properties: { name: 'B', commission: 0.03 } }, rec())).toMatchObject({ allowed: true });
    expect(decideWrite(EXAMPLE_POLICY, admin, 'update', { owner: ['u_bob'], properties: { commission: 0.5 } }, rec())).toMatchObject({ allowed: true });
  });

  it('checks creates against the record that would exist', () => {
    expect(decideWrite(EXAMPLE_POLICY, alice, 'create', { owner: ['u_alice'], properties: { name: 'N' } }).allowed).toBe(false); // owner is read-only for agents
    const open = { ...EXAMPLE_POLICY, readOnlyFields: [] };
    expect(decideWrite(open, alice, 'create', { owner: ['u_alice'], properties: { name: 'N' } }).allowed).toBe(true);
    expect(decideWrite(open, alice, 'create', { owner: ['u_bob'] }).allowed).toBe(false);
  });

  it('masks hidden fields except for the excepted subject', () => {
    expect(mask(EXAMPLE_POLICY, alice, rec()).properties).not.toHaveProperty('commission');
    expect(mask(EXAMPLE_POLICY, admin, rec()).properties).toHaveProperty('commission', 0.03);
  });

  it('evaluates operators and $user references', () => {
    const r = { ...rec(), properties: { ...rec().properties, tags: ['vip', 'new'], price: 5 } };
    expect(condHolds({ field: 'properties.tags', op: 'contains', value: 'vip' }, r, alice)).toBe(true);
    expect(condHolds({ field: 'properties.region', op: 'in', value: '$user.teams' }, r, alice)).toBe(true);
    expect(condHolds({ field: 'properties.region', op: 'not_in', value: ['east'] }, r, alice)).toBe(false);
    expect(condHolds({ field: 'properties.missing', op: 'not_exists' }, r, alice)).toBe(true);
    expect(condHolds({ field: 'properties.price', op: 'neq', value: 5 }, r, alice)).toBe(false);
    expect(condHolds({ field: 'properties.region', op: 'eq', value: '$user.attrs.nope' }, r, alice)).toBe(false);
    expect(fieldValue(r, 'properties.list.option_a')).toBe('x');
  });

  it('rejects malformed policies', () => {
    const bad = [
      { rules: [] },
      { rules: [{ id: 'a', effect: 'allow', actions: ['read'] }, { id: 'a', effect: 'allow', actions: ['read'] }] },
      { rules: [{ id: 'a', effect: 'maybe', actions: ['read'] }] },
      { rules: [{ id: 'a', effect: 'allow', actions: ['read'], record: [{ field: 'properties.x', op: 'eq' }] }] },
      { rules: [{ id: 'a', effect: 'allow', actions: ['read'], record: [{ field: '__proto__', op: 'exists' }] }] },
      { rules: [{ id: 'a', effect: 'allow', actions: ['read'] }], extra: true },
    ];
    for (const b of bad) expect(policyDoc.safeParse(b).success).toBe(false);
    expect(policyDoc.safeParse(EXAMPLE_POLICY).success).toBe(true);
  });
});
