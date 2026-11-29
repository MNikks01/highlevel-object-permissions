import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { RemoteError } from '../errors.js';
import { remoteRequests } from '../obs/metrics.js';
import type { HighLevelClient, ObjRecord, RecordInput } from './types.js';

export interface Faults { rate?: number; random?: () => number }

type Row = { id: string; owner: string[]; followers: string[]; properties: Record<string, unknown>; created_at: Date; updated_at: Date };
const toRecord = (r: Row): ObjRecord => ({ id: r.id, owner: r.owner, followers: r.followers, properties: r.properties, createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString() });

/** A fake HighLevel sub-account in Postgres. Note: HighLevel itself enforces no record-level rules; neither does this. */
export class SandboxClient implements HighLevelClient {
  constructor(private readonly db: Db, private readonly faults: Faults = {}) {}

  private async call<T>(op: string, fn: () => Promise<T>): Promise<T> {
    if ((this.faults.random ?? Math.random)() < (this.faults.rate ?? 0)) {
      remoteRequests.inc({ api: 'highlevel', op, result: '503' });
      throw new RemoteError(`sandbox: injected 503 on ${op}`, 'highlevel', 503, op);
    }
    const out = await fn();
    remoteRequests.inc({ api: 'highlevel', op, result: '200' });
    return out;
  }

  searchRecords(locationId: string, objectKey: string, page: number, pageLimit: number) {
    return this.call('searchRecords', async () => {
      const { rows } = await this.db.query<Row>('SELECT * FROM sbx_records WHERE location_id=$1 AND object_key=$2 ORDER BY created_at, id LIMIT $3 OFFSET $4',
        [locationId, objectKey, pageLimit, (page - 1) * pageLimit]);
      const total = await this.db.query<{ n: number }>('SELECT count(*)::int AS n FROM sbx_records WHERE location_id=$1 AND object_key=$2', [locationId, objectKey]);
      return { records: rows.map(toRecord), total: Number(total.rows[0]!.n) };
    });
  }

  getRecord(locationId: string, objectKey: string, id: string) {
    return this.call('getRecord', async () => {
      const r = (await this.db.query<Row>('SELECT * FROM sbx_records WHERE location_id=$1 AND object_key=$2 AND id=$3', [locationId, objectKey, id])).rows[0];
      return r ? toRecord(r) : null;
    });
  }

  createRecord(locationId: string, objectKey: string, input: RecordInput) {
    return this.call('createRecord', async () => {
      const { rows } = await this.db.query<Row>('INSERT INTO sbx_records (location_id, object_key, id, owner, followers, properties) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
        [locationId, objectKey, randomUUID().replace(/-/g, '').slice(0, 24), input.owner ?? [], input.followers ?? [], JSON.stringify(input.properties ?? {})]);
      return toRecord(rows[0]!);
    });
  }

  updateRecord(locationId: string, objectKey: string, id: string, input: RecordInput) {
    return this.call('updateRecord', async () => {
      const { rows } = await this.db.query<Row>(
        `UPDATE sbx_records SET owner=coalesce($4, owner), followers=coalesce($5, followers), properties = properties || coalesce($6::jsonb, '{}'::jsonb), updated_at=now()
         WHERE location_id=$1 AND object_key=$2 AND id=$3 RETURNING *`,
        [locationId, objectKey, id, input.owner ?? null, input.followers ?? null, input.properties ? JSON.stringify(input.properties) : null]);
      if (!rows[0]) throw new RemoteError(`record ${id} not found`, 'highlevel', 404, 'updateRecord');
      return toRecord(rows[0]);
    });
  }

  deleteRecord(locationId: string, objectKey: string, id: string) {
    return this.call('deleteRecord', async () => { await this.db.query('DELETE FROM sbx_records WHERE location_id=$1 AND object_key=$2 AND id=$3', [locationId, objectKey, id]); });
  }

  listUsers(locationId: string) {
    return this.call('listUsers', async () => (await this.db.query<{ id: string; name: string; role: string }>('SELECT id, name, role FROM sbx_users WHERE location_id=$1 ORDER BY id', [locationId])).rows);
  }
}
