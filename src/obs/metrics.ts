import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const decisionsTotal = new client.Counter({
  name: 'authz_decisions_total', help: 'Authorization decisions by action and result', labelNames: ['action', 'allowed'] as const, registers: [registry],
});

export const decisionDuration = new client.Histogram({
  name: 'authz_decision_duration_seconds', help: 'Time to load the policy and evaluate one decision', buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1], registers: [registry],
});

export const listScanned = new client.Histogram({
  name: 'list_upstream_pages_scanned', help: 'Upstream pages read to fill one filtered list page', buckets: [1, 2, 3, 5, 10, 20], registers: [registry],
});

export const policyPublishes = new client.Counter({ name: 'policy_publishes_total', help: 'Policy versions published', registers: [registry] });

export const remoteRequests = new client.Counter({
  name: 'remote_requests_total', help: 'Calls to HighLevel (or the sandbox) by operation and result', labelNames: ['api', 'op', 'result'] as const, registers: [registry],
});

export const rateLimitDeferrals = new client.Counter({
  name: 'rate_limit_deferrals_total', help: 'Jobs parked until a rate limit window resets', labelNames: ['api'] as const, registers: [registry],
});

export const jobAttempts = new client.Counter({
  name: 'job_attempts_total', help: 'Job attempts by kind and outcome', labelNames: ['kind', 'outcome'] as const, registers: [registry],
});

export const queueDepth = new client.Gauge({
  name: 'job_queue_depth', help: 'Jobs by status (sampled on scrape)', labelNames: ['status'] as const, registers: [registry],
});
