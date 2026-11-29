import { RateLimitedError, RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import { withSpan } from '../obs/tracing.js';
import type { HighLevelClient, HlUser, ObjRecord, RecordInput } from './types.js';

class TokenBucket {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly rps: number) { this.tokens = rps; }
  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.rps, this.tokens + ((now - this.last) / 1000) * this.rps);
      this.last = now;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      await new Promise((r) => setTimeout(r, Math.ceil(((1 - this.tokens) / this.rps) * 1000)));
    }
  }
}

export interface HttpOptions { baseUrl: string; token: string; version: string; rps: number; fetch?: typeof fetch; now?: () => number }

const toRecord = (r: Record<string, unknown>): ObjRecord => ({
  id: String(r.id),
  owner: Array.isArray(r.owner) ? r.owner.map(String) : [],
  followers: Array.isArray(r.followers) ? r.followers.map(String) : [],
  properties: (r.properties as Record<string, unknown>) ?? {},
  createdAt: r.createdAt as string | undefined,
  updatedAt: r.updatedAt as string | undefined,
});

/**
 * Live HighLevel client for custom object records.
 *
 * Verified in the public docs (marketplace.gohighlevel.com/docs, read 2026-11-29):
 *   POST /objects/{schemaKey}/records/search  { locationId, page, pageLimit, query }  ->  { records, total },
 *   with records shaped { id, owner[], followers[], properties, createdAt, updatedAt }.
 * Assumed from the same docs section, not yet tested with a real token: GET, POST, PUT and DELETE on
 * /objects/{schemaKey}/records[/{id}]?locationId= with { record } envelopes, and GET /users/?locationId=.
 */
export class HttpHighLevelClient implements HighLevelClient {
  private readonly bucket: TokenBucket;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: HttpOptions) {
    this.bucket = new TokenBucket(opts.rps);
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private async request<T>(op: string, method: string, path: string, body?: unknown): Promise<T | null> {
    return withSpan(`highlevel.${op}`, { 'http.request.method': method, 'url.path': path.split('?')[0]! }, async () => {
      await this.bucket.take();
      let res: Response;
      try {
        res = await this.fetchFn(`${this.opts.baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.opts.token}`, Version: this.opts.version, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        remoteRequests.inc({ api: 'highlevel', op, result: 'network' });
        throw new RemoteError(`network error: ${(err as Error).message}`, 'highlevel', 0, op);
      }
      remoteRequests.inc({ api: 'highlevel', op, result: String(res.status) });
      if (res.status === 429) throw new RateLimitedError('highlevel', this.now() + Number(res.headers.get('retry-after') ?? 10) * 1000, '429');
      if (res.status === 404) return null;
      if (!res.ok) throw new RemoteError(`${method} ${path.split('?')[0]} -> ${res.status}`, 'highlevel', res.status, op, await res.text().catch(() => ''));
      return res.status === 204 ? null : ((await res.json().catch(() => null)) as T);
    });
  }

  private p(key: string, id?: string) { return `/objects/${encodeURIComponent(key)}/records${id ? `/${encodeURIComponent(id)}` : ''}`; }

  async searchRecords(locationId: string, objectKey: string, page: number, pageLimit: number) {
    const out = await this.request<{ records: Record<string, unknown>[]; total: number }>('searchRecords', 'POST', `${this.p(objectKey)}/search`, { locationId, page, pageLimit, query: '' });
    if (!out) throw new RemoteError(`object ${objectKey} not found`, 'highlevel', 404, 'searchRecords');
    return { records: (out.records ?? []).map(toRecord), total: Number(out.total ?? 0) };
  }

  async getRecord(locationId: string, objectKey: string, id: string) {
    const out = await this.request<{ record: Record<string, unknown> }>('getRecord', 'GET', `${this.p(objectKey, id)}?locationId=${encodeURIComponent(locationId)}`);
    return out?.record ? toRecord(out.record) : null;
  }

  async createRecord(locationId: string, objectKey: string, input: RecordInput) {
    const out = await this.request<{ record: Record<string, unknown> }>('createRecord', 'POST', this.p(objectKey), { locationId, ...input });
    if (!out?.record) throw new RemoteError('create record: no record in response', 'highlevel', 502, 'createRecord', out);
    return toRecord(out.record);
  }

  async updateRecord(locationId: string, objectKey: string, id: string, input: RecordInput) {
    const out = await this.request<{ record: Record<string, unknown> }>('updateRecord', 'PUT', `${this.p(objectKey, id)}?locationId=${encodeURIComponent(locationId)}`, input);
    if (!out?.record) throw new RemoteError(`record ${id} not found`, 'highlevel', 404, 'updateRecord');
    return toRecord(out.record);
  }

  async deleteRecord(locationId: string, objectKey: string, id: string) {
    await this.request('deleteRecord', 'DELETE', `${this.p(objectKey, id)}?locationId=${encodeURIComponent(locationId)}`);
  }

  async listUsers(locationId: string): Promise<HlUser[]> {
    const out = await this.request<{ users: { id: string; name?: string; firstName?: string; lastName?: string; roles?: { role?: string } }[] }>('listUsers', 'GET', `/users/?locationId=${encodeURIComponent(locationId)}`);
    return (out?.users ?? []).map((u) => ({ id: u.id, name: u.name ?? [u.firstName, u.lastName].filter(Boolean).join(' '), role: u.roles?.role ?? 'user' }));
  }
}
