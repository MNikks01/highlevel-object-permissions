import { z } from 'zod';

export const ACTIONS = ['read', 'create', 'update', 'delete'] as const;
export type Action = (typeof ACTIONS)[number];

/** owner, followers, id, createdAt, updatedAt, or properties.<key>. */
const fieldPath = z.string().regex(/^(owner|followers|id|createdAt|updatedAt|properties\.[A-Za-z0-9_.]{1,100})$/, 'owner | followers | id | createdAt | updatedAt | properties.<key>');
const propertyPath = z.string().regex(/^(owner|followers|properties\.[A-Za-z0-9_.]{1,100})$/, 'owner | followers | properties.<key>');
const scalar = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

/** Strings like "$user.id", "$user.role", "$user.teams" or "$user.attrs.region" refer to the acting user. */
export const condition = z.object({
  field: fieldPath,
  op: z.enum(['eq', 'neq', 'in', 'not_in', 'contains', 'exists', 'not_exists']),
  value: z.union([scalar, z.array(scalar).max(200)]).optional(),
}).strict().refine((c) => (c.op === 'exists' || c.op === 'not_exists') === (c.value === undefined), 'value is required, except for exists and not_exists');

export const subject = z.object({
  roles: z.array(z.string().max(50)).min(1).max(20).optional(),
  teams: z.array(z.string().max(100)).min(1).max(50).optional(),
  userIds: z.array(z.string().max(64)).min(1).max(200).optional(),
}).strict();

export const rule = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  effect: z.enum(['allow', 'deny']),
  actions: z.array(z.enum(ACTIONS)).min(1),
  /** Who the rule applies to; omitted = everyone. All given parts must match. */
  subject: subject.optional(),
  /** Conditions on the record; all must hold. */
  record: z.array(condition).max(10).optional(),
  description: z.string().max(300).optional(),
}).strict();

const fieldGroup = z.object({ fields: z.array(propertyPath).min(1).max(100), except: subject.optional() }).strict();

/**
 * A policy for one custom object. Evaluation is default-deny: an action is allowed only if some
 * allow rule matches and no deny rule matches.
 */
export const policyDoc = z.object({
  rules: z.array(rule).min(1).max(200).refine((r) => new Set(r.map((x) => x.id)).size === r.length, 'rule ids must be unique'),
  /** Hidden from (and not writable by) everyone the group's `except` does not match. */
  hiddenFields: z.array(fieldGroup).max(50).default([]),
  /** Visible but not changeable (on create or update) by everyone the group's `except` does not match. */
  readOnlyFields: z.array(fieldGroup).max(50).default([]),
}).strict();

export type PolicyDoc = z.infer<typeof policyDoc>;
export type Rule = z.infer<typeof rule>;
export type Condition = z.infer<typeof condition>;
export type Subject = z.infer<typeof subject>;
