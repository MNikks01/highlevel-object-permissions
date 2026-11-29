# 02. Technical Design: record- and field-level permissions for custom objects

## Scope

A policy service with an enforcing API in front of HighLevel's custom object records. It uses a sub-account token with record read and write scopes. Admins manage users' attributes, tokens and policies. End users call the records API with personal tokens.

## Components

```
            ┌──────────── API (Fastify) ──────────────┐
 end user ─►│ /v1/objects/:key/records[/:id]  (pat_…) │─► authenticate ─► load published policy ─► decide ─► HighLevel
 admin ────►│ /v1/admin/*                  (API_KEY)  │─► policies, users, tokens, explain, decisions, audit
            └─────────────────────────────────────────┘
 worker ──► policy.simulate job (paged over every record × user × action, checkpointed)
```

| Table | Purpose |
|---|---|
| `policies` | Immutable versions. A partial unique index allows one `published` version per object. Rollback means publishing an older version |
| `users` | Role synced from HighLevel. Teams and attributes are set by an admin and referenced as `$user.teams` and `$user.attrs.*` |
| `api_tokens` | Personal tokens, stored as SHA-256 only, revocable, with last use recorded |
| `decisions` | Every single-record decision and write, plus one row per list request: user, action, allowed, rule, reason, policy version |
| `simulations` | Draft impact results: totals per action (gained or lost) and examples |
| `jobs`, `audit_log` | The same queue engine as the sibling projects, and admin actions |

## Policy language

```json
{ "rules": [
    { "id": "admins-all", "effect": "allow", "actions": ["read","create","update","delete"], "subject": { "roles": ["admin"] } },
    { "id": "own-listings", "effect": "allow", "actions": ["read","update","delete"], "record": [{ "field": "owner", "op": "contains", "value": "$user.id" }] },
    { "id": "region-read", "effect": "allow", "actions": ["read"], "record": [{ "field": "properties.region", "op": "eq", "value": "$user.attrs.region" }] },
    { "id": "closed-is-final", "effect": "deny", "actions": ["update","delete"], "subject": { "roles": ["user"] }, "record": [{ "field": "properties.status", "op": "eq", "value": "closed" }] } ],
  "hiddenFields":   [{ "fields": ["properties.commission"], "except": { "roles": ["admin"] } }],
  "readOnlyFields": [{ "fields": ["owner"], "except": { "roles": ["admin"] } }] }
```

- **Operators:** `eq`, `neq`, `in`, `not_in`, `contains`, `exists`, `not_exists`.
- **Fields:** `owner`, `followers`, `id`, timestamps and `properties.<key>`. Property keys may contain dots, as in HighLevel.
- **Strict validation:** zod rejects unknown fields, bad operators, a missing `value` and duplicate rule ids. It caps rules and conditions, and allow-lists field paths (so no `__proto__`).

## Decision algorithm

1. **read and delete:** collect the rules whose action, subject and record conditions all match. Any deny gives **deny**. Else any allow gives **allow**. Else **deny** (default). The deciding rule id is returned.
2. **create:** decide `create` on the record as it would exist. The proxy defaults `owner` to the caller.
3. **update:** decide `update` on the record *before* and *after* applying the change. Both must allow it, so a user can't move a record out of their own reach.
4. **writes:** must not change any hidden or read-only field that applies to the user.
5. **reads:** hidden fields are removed from responses. A record the user may not read is answered with **404**, the same as a missing one.

## Lists

HighLevel's search can't express these rules, so the proxy filters upstream pages of 100.
- It reads at most `LIST_MAX_SCAN_PAGES` per call.
- The cursor encodes the upstream page and offset, and is validated.
- A short page with a cursor means "continue". A null cursor means the end.

This keeps every page bounded in cost and never skips or repeats a record. The randomized check proves that against brute force.

## Simulation

A job walks every record (100 per page) × every user × read, update and delete, comparing the published policy with the draft. Totals and up to 25 examples are committed with the page checkpoint in one transaction, fenced on the job lease, so a retry never double-counts. Progress refreshes the attempt budget.

## Security

- **Two trust levels:** the admin API key, required in live mode, and per-user tokens. Users can't act as one another: the token *is* the identity. The admin key isn't accepted on the user API.
- **Tokens:** 32 random bytes, stored only as a SHA-256 hash, format-checked before lookup. Unknown and revoked tokens fail the same way.
- **Input validation:** strict schemas on every input. Ids and object keys are allow-listed because they become URL path segments. There's a 256 KB body limit.
- **Other protections:** per-caller rate limit, security headers, a CSP with script and style hashes for the UI, and timing-safe key comparison.
- **CI:** `npm audit`, CodeQL and a Trivy image scan.

## Observability

- **Logs:** pino JSON with trace ids.
- **Traces:** OpenTelemetry spans per HighLevel call and per job.
- **Prometheus metrics:** `authz_decisions_total{action,allowed}`, `authz_decision_duration_seconds`, `list_upstream_pages_scanned`, `policy_publishes_total`, `remote_requests_total`, `job_*`.

## Honest limits

1. **Enforcement covers this API only.** The HighLevel UI and other API clients bypass it.
2. **Update is read-check-write.** HighLevel has no conditional update, so a concurrent edit between the check and the write isn't re-checked.
3. **Post-filtering costs upstream reads.** Owner-only rules could be pushed into the search query if HighLevel's search supported them.
4. **Every list loads the policy from Postgres** (one indexed read). There's no cache yet.
5. **Live endpoints other than search** (get, create, update, delete, users) and their envelopes aren't yet tested with a real token.

## Alternatives considered

- **A rules engine library (CEL, OPA):** more expressive, but a large dependency and a language admins must learn. A small JSON language covers the stated needs and is easy to validate and explain.
- **Filtering inside the HighLevel search query:** cheaper, but not possible with today's search API.
