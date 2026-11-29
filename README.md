# 03. Implementation & Demo Guide: HighLevel custom object permissions

Record-level and field-level permissions for HighLevel custom objects:
- versioned policies with default deny and deny-beats-allow
- an enforcing records API with per-user tokens
- hidden and read-only fields
- explainable decisions and an audit log
- a job that simulates a draft policy's impact before it's published

Built as a standalone add-on, because HighLevel is closed source. **Docs:** [01 Product Opportunity Brief](docs/01-product-opportunity-brief.md) · [02 Technical Design](docs/02-technical-design.md) · this page.

**Team fit is not confirmed** (likely Contacts / CRM).

## What is implemented

- **Policy language:** allow and deny rules per action, scoped by role, team or user, with record conditions using `$user` references. It's strictly validated.
- **Enforcement:**
  - Lists contain only readable records and are masked, with a bounded-cost cursor.
  - An unreadable record returns 404.
  - Updates are checked both before and after the change.
  - Writes can't change hidden or read-only fields.
  - Creates default the owner to the caller.
- **Admin:** sync users from HighLevel, set teams and attributes, issue and revoke tokens, save drafts, simulate, publish (rollback means publishing an old version), explain a decision, and query decisions and audit.
- **Platform:** Postgres job queue (leases, fencing, backoff, rate-limit deferral), JSON logs with trace ids, Prometheus, OpenTelemetry, rate limit, CSP, graceful shutdown.
- **Sandbox:** a sub-account with 4 users, listings and an example policy. The UI lets you act as admin or an agent.

**Limits:** it enforces only requests that go through this API, so the HighLevel UI still shows everything. Search is verified against the public docs. The other record endpoints are assumed from the same docs and **not yet tested with a real token**.

## Run it locally

```bash
npm ci
npm run dev            # http://localhost:3000, then "Seed sandbox" and switch users
```

Full stack (Postgres 16, API, 2 workers, Jaeger at :16686):

```bash
docker compose up --build -d
BASE=http://localhost:3000 scripts/smoke.sh   # ADMIN_KEY=... if API_KEY is set
```

Checks: `npm run check` (lint, typecheck, tests) and `npm run fuzz -- 200`. Settings are in [.env.example](.env.example).

## Test results (2026-11-29, local machine)

| Check | Result |
|---|---|
| Unit, integration and API tests (Vitest, embedded Postgres) | **21 passed**. Covers default deny, deny overrides, operators and `$user` references, before-and-after update checks, read-only and hidden fields, masks, policy validation (including `__proto__` paths), lists equal to brute force across page sizes and scan limits, 404 not leaking existence, write enforcement with the deciding rule logged, atomic publish and rollback, simulation totals checked against brute force, token hashing and revocation, listing under 20% HighLevel read failures, the API (two trust levels, cursor validation, rate limit, CSP), and the HTTP client's search body |
| Randomized check: 200 random policies × random records (up to 260) × 4 users, random page sizes and scan limits | **0 violations.** Every list exactly matched brute force, in order, with no duplicates and correct masks. Single-record reads agreed with the decision |
| `scripts/smoke.sh` against the built service (embedded Postgres), 300 listings | Passed. Another region's listing returned 404. Editing your own open listing gave 200. Editing your own closed listing gave 403 (`closed-is-final`). Handing a listing to someone else gave 403. The draft simulation showed `read.lost 222, delete.lost 220, update.gained 80` before publishing |

All results come from **synthetic sandbox data**.

## Known limitations and next steps

1. **Not enforced in the HighLevel UI.** That needs native support. This shows the model and the enforcement logic.
2. **Live record endpoints are unconfirmed** apart from search. Next: test with a sub-account token.
3. **There's no conditional update upstream,** so a race between the check and the write is possible (doc 02).
4. **There's no policy cache,** and lists post-filter (extra upstream reads for narrow users).
5. **One admin key.** Next: admin login through HighLevel OAuth, so actions are attributed to a real user.
6. **Not pushed, deployed or shared anywhere.**
