import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { loadConfig } from '../src/config.js';
import { HttpHighLevelClient } from '../src/highlevel/http.js';
import { log, setup } from './helpers.js';

const ADMIN = { authorization: `Bearer ${'a'.repeat(32)}` };

async function app(extra: { API_KEY?: string; RATE_LIMIT_PER_MINUTE?: number } = {}) {
  const t = await setup();
  const a = buildApp({ db: t.db, hl: t.hl, queue: t.queue, log, config: { HIGHLEVEL_MODE: 'sandbox', API_KEY: 'a'.repeat(32), ...extra } });
  const seed = (await a.inject({ method: 'POST', url: '/v1/sandbox/seed', payload: { records: 80 }, headers: ADMIN })).json();
  return { ...t, a, seed };
}

describe('API', () => {
  it('end users act only as themselves through their token', async () => {
    const { a, seed } = await app();
    const as = (u: string) => ({ authorization: `Bearer ${seed.tokens[u]}` });
    expect((await a.inject({ url: '/v1/me', headers: as('u_bob') })).json()).toMatchObject({ id: 'u_bob', role: 'user' });
    expect((await a.inject({ url: '/v1/objects/custom_objects.listing/records' })).statusCode).toBe(401);
    expect((await a.inject({ url: '/v1/objects/custom_objects.listing/records', headers: ADMIN })).statusCode).toBe(401);
    const alice = (await a.inject({ url: '/v1/objects/custom_objects.listing/records?limit=100', headers: as('u_alice') })).json();
    const admin = (await a.inject({ url: '/v1/objects/custom_objects.listing/records?limit=100', headers: as('u_admin') })).json();
    expect(alice.items.length).toBeLessThan(admin.items.length);
    const hidden = admin.items.find((x: { id: string; owner: string[]; properties: { region: string } }) => !alice.items.some((y: { id: string }) => y.id === x.id))!;
    expect((await a.inject({ url: `/v1/objects/custom_objects.listing/records/${hidden.id}`, headers: as('u_alice') })).statusCode).toBe(404);
    const forbidden = await a.inject({ method: 'PATCH', url: `/v1/objects/custom_objects.listing/records/${alice.items[0].id}`, headers: as('u_alice'), payload: { owner: ['u_alice', 'u_bob'] } });
    expect(forbidden.statusCode).toBe(403);
    expect((await a.inject({ url: '/v1/objects/custom_objects.listing/records?cursor=bad', headers: as('u_alice') })).statusCode).toBe(400);
  });

  it('admin API: policies, explain, decisions, audit; requires the admin key', async () => {
    const { a, drain } = await app();
    expect((await a.inject({ url: '/v1/admin/locations/loc_demo/users' })).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url: '/v1/admin/locations/loc_demo/users/sync', headers: ADMIN })).json()).toEqual({ synced: 4 });
    expect((await a.inject({ method: 'PUT', url: '/v1/admin/locations/loc_demo/users/u_bob', headers: ADMIN, payload: { attrs: { region: 'east' } } })).json().attrs).toEqual({ region: 'east' });
    const bad = await a.inject({ method: 'POST', url: '/v1/admin/locations/loc_demo/objects/custom_objects.listing/policies', headers: ADMIN, payload: { doc: { rules: [{ id: 'x', effect: 'allow', actions: ['fly'] }] } } });
    expect(bad.statusCode).toBe(400);
    const draft = (await a.inject({ method: 'POST', url: '/v1/admin/locations/loc_demo/objects/custom_objects.listing/policies', headers: ADMIN, payload: { doc: { rules: [{ id: 'all-read', effect: 'allow', actions: ['read'] }] } } })).json();
    expect(draft.version).toBe(2);
    const sim = (await a.inject({ method: 'POST', url: `/v1/admin/policies/${draft.id}/simulations`, headers: ADMIN })).json();
    await drain();
    expect((await a.inject({ url: `/v1/admin/simulations/${sim.id}`, headers: ADMIN })).json().status).toBe('completed');
    const explain = (await a.inject({ method: 'POST', url: '/v1/admin/authorize', headers: ADMIN, payload: { locationId: 'loc_demo', objectKey: 'custom_objects.listing', userId: 'u_bob', action: 'delete', record: { owner: ['u_alice'] } } })).json();
    expect(explain).toMatchObject({ allowed: false, reason: 'no rule allows delete' });
    await a.inject({ method: 'POST', url: `/v1/admin/policies/${draft.id}/publish`, headers: ADMIN });
    const audit = (await a.inject({ url: '/v1/admin/locations/loc_demo/audit', headers: ADMIN })).json().items.map((x: { action: string }) => x.action);
    expect(audit).toEqual(expect.arrayContaining(['users.synced', 'user.attributes_set', 'policy.draft_saved', 'policy.published', 'token.created']));
  });

  it('rate limits, sets security headers and refuses insecure live config', async () => {
    const { a, seed } = await app({ RATE_LIMIT_PER_MINUTE: 2 });
    const h = { authorization: `Bearer ${seed.tokens.u_bob}` };
    // Seeding used 1 of 2. Rotating fake tokens does not open new buckets, so the real token is limited too.
    const codes = [];
    for (const auth of [`Bearer pat_${'x'.repeat(43)}`, `Bearer pat_${'y'.repeat(43)}`]) codes.push((await a.inject({ url: '/v1/me', headers: { authorization: auth } })).statusCode);
    codes.push((await a.inject({ url: '/v1/me', headers: h })).statusCode);
    expect(codes).toEqual([401, 429, 429]);
    expect((await a.inject({ url: '/' })).headers['content-security-policy']).toMatch(/script-src 'sha256-/);
    expect(() => loadConfig({ HIGHLEVEL_MODE: 'live', HIGHLEVEL_TOKEN: 't' })).toThrow(/API_KEY/);
  });
});

describe('HighLevel HTTP client', () => {
  it('searches with the documented body and maps records', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ records: [{ id: 'r1', owner: ['u1'], followers: [], properties: { a: 1 } }], total: 1 })); }) as unknown as typeof globalThis.fetch;
    const c = new HttpHighLevelClient({ baseUrl: 'https://hl.test', token: 't', version: '2021-07-28', rps: 1000, fetch });
    expect(await c.searchRecords('L', 'custom_objects.pet', 2, 100)).toEqual({ records: [{ id: 'r1', owner: ['u1'], followers: [], properties: { a: 1 }, createdAt: undefined, updatedAt: undefined }], total: 1 });
    expect(calls[0]!.url).toBe('https://hl.test/objects/custom_objects.pet/records/search');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ locationId: 'L', page: 2, pageLimit: 100, query: '' });
  });
});
