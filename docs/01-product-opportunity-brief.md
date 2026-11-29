# 01. Product Opportunity Brief: permissions for HighLevel custom objects

**Target:** HighLevel Custom Objects. **Likely team fit:** SDE III Backend, Contacts / CRM (Remote India). **This fit is my inference;** confirm which team owns custom objects before pitching this.
**Status of the feature (checked 2026-11-28):** requested, marked **Planned**, not shipped.

## The problem

Businesses use custom objects for data that isn't a contact or a deal: property listings, policies, tickets, vehicles, student files. In a shared sub-account, every user with access to an object sees and edits every record and every field. Teams need rules like "agents see their own listings and their region's, nobody but admins sees commission, and closed listings can't be edited." Today they either accept that everyone sees everything, or they split work across sub-accounts and lose shared reporting.

## Evidence

| Signal | Source |
|---|---|
| "Permissions for objects": **177 votes**, status **Planned** | [ideas.gohighlevel.com/custom-objects/p/permissions-for-objects](https://ideas.gohighlevel.com/custom-objects/p/permissions-for-objects) |
| Custom object records expose `owner[]`, `followers[]` and `properties` through the public API, which is what record-level rules need | [HighLevel API docs: Search Object Records](https://marketplace.gohighlevel.com/docs/ghl/objects/search-object-records/) |

What is *not* evidence: I don't know how many accounts are blocked on this, or which rules they need most. The rule set here is my guess at the common cases.

## Proposed feature

```
Admin writes a policy ─► Simulate: who gains or loses what ─► Publish (versioned, rollback = publish old version)
                                                                  │
User request ─► token → user ─► decide(read/create/update/delete) ─► masked result, or 403 / 404, logged with the rule
```

1. **Rules per object:**
   - Allow and deny rules for read, create, update and delete. A rule can be scoped by role, team or user.
   - A rule can test record conditions such as "owner is me", "region is my team" or "status is closed".
   - Default deny, and deny beats allow.
2. **Field-level control:** hidden fields (e.g. commission) and read-only fields (e.g. owner), each with exceptions.
3. **Safe writes:** a user can't edit a record into a state they couldn't create. For example, they can't hand their record to someone else, or change a field they can't see.
4. **No leaks:** a record you may not read returns 404 rather than 403, so its existence isn't revealed.
5. **Change safely:** every policy is a version. Simulating a draft shows, per action, how many user-record pairs gain or lose access, with examples, before anyone publishes.
6. **Explain and audit:** every decision names the rule that decided it. Decisions and admin changes are logged.

## Why HighLevel should care

- **It unlocks shared sub-accounts** for teams with sensitive records. Without it, agencies split accounts or skip custom objects.
- **It's the kind of work that's easy to get subtly wrong:** list filtering that leaks, writes that move records out of scope, and policy changes nobody can preview. The design and the tests target exactly those failures.

## What this add-on can and cannot do

- It enforces the rules **for every request that goes through it**: a custom app, a client portal or integrations, using per-user tokens.
- It **cannot change what the HighLevel UI shows.** Users who log in to HighLevel still see everything. Only a native implementation can enforce rules everywhere.
- List filtering happens after the HighLevel search (the search API can't express these rules), so users who can see few records cost extra upstream reads.
