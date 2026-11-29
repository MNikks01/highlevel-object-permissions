import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().default('pglite://.data/pg'),
  /** sandbox = fake sub-account in Postgres; live = HighLevel API v2. */
  HIGHLEVEL_MODE: z.enum(['sandbox', 'live']).default('sandbox'),
  HIGHLEVEL_BASE_URL: z.url().default('https://services.leadconnectorhq.com'),
  HIGHLEVEL_API_VERSION: z.string().default('2021-07-28'),
  /** Sub-account (location) token with objects/record read and write scopes. */
  HIGHLEVEL_TOKEN: z.string().optional(),
  HIGHLEVEL_RPS: z.coerce.number().positive().default(10),
  SANDBOX_FAULT_RATE: z.coerce.number().min(0).max(1).default(0),
  ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  JOB_LEASE_SECONDS: z.coerce.number().int().positive().default(30),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  /** Upstream pages one list request may scan to fill a page of permitted records. */
  LIST_MAX_SCAN_PAGES: z.coerce.number().int().positive().default(10),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  /** Admin key for /v1/admin/* and /v1/authorize. End users use per-user tokens issued by an admin. */
  API_KEY: z.string().min(16).optional(),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(25_000),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = schema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (cfg.HIGHLEVEL_MODE === 'live' && !cfg.HIGHLEVEL_TOKEN) throw new Error('HIGHLEVEL_TOKEN is required when HIGHLEVEL_MODE=live');
  // A permissions service whose admin API is open would let anyone rewrite the rules.
  if (cfg.HIGHLEVEL_MODE === 'live' && cfg.ROLE !== 'worker' && !cfg.API_KEY) throw new Error('API_KEY is required when HIGHLEVEL_MODE=live');
  return cfg;
}
