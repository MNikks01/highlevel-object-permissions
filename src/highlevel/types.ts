/** A custom object record as HighLevel returns it (POST /objects/{schemaKey}/records/search). */
export interface ObjRecord {
  id: string;
  owner: string[];
  followers: string[];
  properties: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

export interface HlUser { id: string; name: string; role: string }

export interface RecordInput { owner?: string[]; followers?: string[]; properties?: Record<string, unknown> }

export interface HighLevelClient {
  searchRecords(locationId: string, objectKey: string, page: number, pageLimit: number): Promise<{ records: ObjRecord[]; total: number }>;
  getRecord(locationId: string, objectKey: string, id: string): Promise<ObjRecord | null>;
  createRecord(locationId: string, objectKey: string, input: RecordInput): Promise<ObjRecord>;
  updateRecord(locationId: string, objectKey: string, id: string, input: RecordInput): Promise<ObjRecord>;
  deleteRecord(locationId: string, objectKey: string, id: string): Promise<void>;
  listUsers(locationId: string): Promise<HlUser[]>;
}
