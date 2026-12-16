import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  timestamp,
  jsonb,
  boolean,
  unique,
  foreignKey,
  index,
  check,
} from "drizzle-orm/pg-core";
const time = (name: string) => timestamp(name, { withTimezone: true });
const base = () => ({
  id: uuid().defaultRandom().primaryKey(),
  createdAt: time("created_at").notNull().defaultNow(),
});
export const action = pgEnum("action", ["refund", "cancel"]);
export const payment = pgEnum("payment", ["paid", "unpaid"]);
export const fulfillment = pgEnum("fulfillment", [
  "processing",
  "shipped",
  "delivered",
  "cancelled",
]);
export const disposition = pgEnum("disposition", [
  "received",
  "processing",
  "executed",
  "denied",
  "pending_review",
  "rejected",
  "invalidated",
  "referred",
]);
export const progress = pgEnum("progress", ["running", "completed", "failed"]);
export const decision = pgEnum("decision", [
  "pending",
  "approved",
  "rejected",
  "invalidated",
  "referred",
]);
export const actor = pgEnum("actor", [
  "customer",
  "agent",
  "reviewer",
  "system",
]);
export const source = pgEnum("source", ["automatic", "reviewer"]);
export const customers = pgTable(
  "customers",
  { ...base(), fixture: text().notNull(), name: text().notNull() },
  (t) => [unique().on(t.fixture, t.name)],
);
export const orders = pgTable(
  "orders",
  {
    ...base(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    reference: integer().notNull(),
    product: text().notNull(),
    currency: text().notNull().default("USD"),
    totalCents: integer("total_cents").notNull(),
    paidCents: integer("paid_cents").notNull(),
    payment: payment().notNull(),
    fulfillment: fulfillment().notNull(),
    verifiedReturn: boolean("verified_return").notNull().default(false),
    cancelledAt: time("cancelled_at"),
    paymentFollowUp: boolean("payment_follow_up").notNull().default(false),
  },
  (t) => [
    unique().on(t.customerId, t.reference),
    unique().on(t.id, t.customerId),
    check(
      "valid_payment",
      sql`${t.currency}='USD' AND ${t.totalCents}>0 AND ((${t.payment}='paid' AND ${t.paidCents}=${t.totalCents}) OR (${t.payment}='unpaid' AND ${t.paidCents}=0))`,
    ),
    check(
      "valid_fulfillment",
      sql`(${t.fulfillment}='cancelled')=(${t.cancelledAt} IS NOT NULL) AND (NOT ${t.verifiedReturn} OR ${t.fulfillment}='delivered') AND (NOT ${t.paymentFollowUp} OR (${t.fulfillment}='cancelled' AND ${t.payment}='paid'))`,
    ),
  ],
);
export const requests = pgTable(
  "support_requests",
  {
    ...base(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    message: text().notNull(),
    selectedOrderId: uuid("selected_order_id"),
    confirmedAction: action("confirmed_action"),
    confirmedAmount: integer("confirmed_amount_cents"),
    confirmedAt: time("confirmed_at"),
    key: text("idempotency_key").notNull(),
    fingerprint: text().notNull(),
    status: disposition().notNull().default("received"),
    outcome: jsonb(),
  },
  (t) => [
    unique().on(t.customerId, t.key),
    unique().on(t.id, t.customerId),
    index("queue").on(t.status, t.createdAt, t.id),
    foreignKey({
      columns: [t.selectedOrderId, t.customerId],
      foreignColumns: [orders.id, orders.customerId],
    }),
    check(
      "confirmation",
      sql`CASE WHEN ${t.confirmedAction} IS NULL THEN ${t.confirmedAt} IS NULL AND ${t.confirmedAmount} IS NULL ELSE ${t.selectedOrderId} IS NOT NULL AND ${t.confirmedAt} IS NOT NULL AND CASE WHEN ${t.confirmedAction}='refund' THEN coalesce(${t.confirmedAmount},0)>0 ELSE ${t.confirmedAmount} IS NULL END END`,
    ),
  ],
);
export const runs = pgTable(
  "agent_runs",
  {
    ...base(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id),
    model: text().notNull(),
    provider: text().notNull(),
    deadlineAt: time("deadline_at").notNull(),
    endedAt: time("ended_at"),
    status: progress().notNull().default("running"),
    failureCode: text("failure_code"),
    recommendation: jsonb(),
  },
  (t) => [
    unique().on(t.requestId, t.id),
    check("run_end", sql`(${t.status}='running')=(${t.endedAt} IS NULL)`),
  ],
);
export const calls = pgTable(
  "tool_calls",
  {
    ...base(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    sequence: integer().notNull(),
    callId: text("call_id").notNull(),
    tool: text().notNull(),
    input: jsonb(),
    redactedResult: jsonb("redacted_result"),
    status: progress().notNull().default("running"),
    failureCode: text("failure_code"),
    endedAt: time("ended_at"),
  },
  (t) => [
    unique().on(t.runId, t.sequence),
    unique().on(t.runId, t.callId),
    check(
      "call_end",
      sql`${t.sequence}>0 AND (${t.status}='running')=(${t.endedAt} IS NULL)`,
    ),
  ],
);
export const escalations = pgTable(
  "escalations",
  {
    ...base(),
    requestId: uuid("request_id").notNull().unique(),
    runId: uuid("run_id").notNull(),
    customerId: uuid("customer_id").notNull(),
    orderId: uuid("order_id"),
    action: action(),
    amount: integer("amount_cents"),
    evidence: jsonb().notNull(),
    policyVersion: text("policy_version").notNull(),
    reason: text().notNull(),
    status: decision().notNull().default("pending"),
    reviewer: text(),
    decidedAt: time("decided_at"),
    note: text(),
  },
  (t) => [
    foreignKey({
      columns: [t.requestId, t.runId],
      foreignColumns: [runs.requestId, runs.id],
    }),
    foreignKey({
      columns: [t.requestId, t.customerId],
      foreignColumns: [requests.id, requests.customerId],
    }),
    foreignKey({
      columns: [t.orderId, t.customerId],
      foreignColumns: [orders.id, orders.customerId],
    }),
    check(
      "proposal",
      sql`(${t.action} IS NULL OR ${t.orderId} IS NOT NULL) AND CASE WHEN ${t.action}='refund' THEN coalesce(${t.amount},0)>0 ELSE ${t.amount} IS NULL END AND CASE WHEN ${t.action} IS NULL THEN ${t.status} IN ('pending','referred') ELSE ${t.status}<>'referred' END`,
    ),
    check(
      "review",
      sql`(${t.status}='pending')=(${t.decidedAt} IS NULL) AND (${t.status}='pending')=(${t.reviewer} IS NULL) AND (${t.status}<>'referred' OR length(trim(coalesce(${t.note},'')))>0)`,
    ),
  ],
);
export const refunds = pgTable(
  "refunds",
  {
    ...base(),
    orderId: uuid("order_id").notNull().unique(),
    requestId: uuid("request_id").notNull().unique(),
    customerId: uuid("customer_id").notNull(),
    amount: integer("amount_cents").notNull(),
    source: source().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.requestId, t.customerId],
      foreignColumns: [requests.id, requests.customerId],
    }),
    foreignKey({
      columns: [t.orderId, t.customerId],
      foreignColumns: [orders.id, orders.customerId],
    }),
    check("positive_refund", sql`${t.amount}>0`),
  ],
);
export const audit = pgTable(
  "audit_logs",
  {
    ...base(),
    actor: actor().notNull(),
    actorId: text("actor_id").notNull(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id),
    event: text().notNull(),
    details: jsonb().notNull(),
  },
  (t) => [index("request_history").on(t.requestId, t.createdAt)],
);
