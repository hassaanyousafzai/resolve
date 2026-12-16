import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  customers,
  requests,
  runs,
  calls,
  orders,
  refunds,
  escalations,
  disposition,
} from "@/db/schema";
import { database, fixture } from "./base";
import { Unavailable } from "@/services/errors";

const facts = {
  reference: orders.reference,
  product: orders.product,
  currency: orders.currency,
  totalCents: orders.totalCents,
  paidCents: orders.paidCents,
  payment: orders.payment,
  fulfillment: orders.fulfillment,
  verifiedReturn: orders.verifiedReturn,
  paymentFollowUp: orders.paymentFollowUp,
  refunded: sql<boolean>`${refunds.id} is not null`,
};
export function ownedOrders(customerId: string) {
  return database()
    .select(facts)
    .from(orders)
    .leftJoin(refunds, eq(orders.id, refunds.orderId))
    .where(eq(orders.customerId, customerId))
    .orderBy(orders.reference);
}
export function publicStatus(row: {
  requestId: string;
  status: string;
  outcome: unknown;
}) {
  const outcome = row.outcome as {
    reason?: string;
    action?: string;
    amount?: number;
    paymentFollowUp?: boolean;
  } | null;
  return {
    requestId: row.requestId,
    status: row.status,
    reason: outcome?.reason,
    action: outcome?.action,
    amount: outcome?.amount,
    paymentFollowUp: outcome?.paymentFollowUp,
  };
}
export async function ownedStatus(customerId: string, id: string) {
  const [row] = await database()
    .select({
      requestId: requests.id,
      status: requests.status,
      outcome: requests.outcome,
    })
    .from(requests)
    .where(and(eq(requests.id, id), eq(requests.customerId, customerId)));
  if (!row) throw new Unavailable();
  return publicStatus(row);
}
const query = z.strictObject({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(disposition.enumValues).optional(),
});
const summary = {
  id: requests.id,
  product: orders.product,
  customer: customers.name,
  createdAt: requests.createdAt,
  status: requests.status,
  reference: orders.reference,
  escalationId: escalations.id,
  action: sql<
    string | null
  >`coalesce(${escalations.action}::text,${requests.outcome}->>'action')`,
  amount: sql<
    number | null
  >`coalesce(${escalations.amount},(${requests.outcome}->>'amount')::int)`,
  reason: sql<
    string | null
  >`coalesce(${requests.outcome}->>'reason',${escalations.reason})`,
  reviewer: escalations.reviewer,
  decidedAt: escalations.decidedAt,
};
const orderJoin = and(
  eq(orders.customerId, requests.customerId),
  sql`${orders.id}::text=coalesce(${escalations.orderId}::text,${requests.outcome}->>'orderId',${requests.selectedOrderId}::text)`,
);
export async function queue(params: URLSearchParams) {
  const { page, limit, status } = query.parse(Object.fromEntries(params));
  const rows = await database()
    .select({ ...summary, excerpt: sql<string>`left(${requests.message},160)` })
    .from(requests)
    .innerJoin(customers, eq(customers.id, requests.customerId))
    .leftJoin(escalations, eq(escalations.requestId, requests.id))
    .leftJoin(orders, orderJoin)
    .where(
      and(
        eq(customers.fixture, fixture()),
        status ? eq(requests.status, status) : undefined,
      ),
    )
    .orderBy(
      desc(sql`${requests.status}='pending_review'`),
      desc(requests.createdAt),
      requests.id,
    )
    .offset((page - 1) * limit)
    .limit(limit + 1);
  return {
    page,
    limit,
    hasMore: rows.length > limit,
    items: rows.slice(0, limit),
  };
}
export async function detail(id: string) {
  return database().transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          ...summary,
          message: requests.message,
          outcome: requests.outcome,
          order: facts,
          proposal: {
            id: escalations.id,
            action: escalations.action,
            amount: escalations.amount,
            status: escalations.status,
            reason: escalations.reason,
            evidence: escalations.evidence,
            policyVersion: escalations.policyVersion,
            note: escalations.note,
          },
          confirmation: {
            action: requests.confirmedAction,
            amount: requests.confirmedAmount,
            at: requests.confirmedAt,
          },
        })
        .from(requests)
        .innerJoin(customers, eq(customers.id, requests.customerId))
        .leftJoin(escalations, eq(escalations.requestId, requests.id))
        .leftJoin(orders, orderJoin)
        .leftJoin(refunds, eq(refunds.orderId, orders.id))
        .where(and(eq(requests.id, id), eq(customers.fixture, fixture())));
      if (!row) throw new Unavailable();
      const history = await tx
        .select()
        .from(runs)
        .where(eq(runs.requestId, id))
        .orderBy(runs.createdAt);
      const trace = await tx
        .select({
          runId: calls.runId,
          sequence: calls.sequence,
          tool: calls.tool,
          input: calls.input,
          result: calls.redactedResult,
          status: calls.status,
          failureCode: calls.failureCode,
          startedAt: calls.createdAt,
          endedAt: calls.endedAt,
        })
        .from(calls)
        .innerJoin(runs, eq(runs.id, calls.runId))
        .where(eq(runs.requestId, id))
        .orderBy(runs.createdAt, calls.sequence);
      return {
        ...row,
        order: row.order?.reference ? row.order : null,
        runs: history,
        trace,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
