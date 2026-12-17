import { tool } from "ai";
import { z } from "zod";
import { and, eq, gt, getTableColumns, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { orders, refunds, requests } from "../db/schema";
import { evaluate } from "../policies/store";
import { submitAction, type Context } from "../services/actions";

const reference = z.int().positive().max(2147483647);
const lookup = z.strictObject({ reference });
export const schemas = {
  get_order: lookup,
  list_customer_orders: z.strictObject({ cursor: reference.optional() }),
  check_refund_eligibility: lookup,
  request_refund: z.strictObject({
    reference,
    amount: z.int().describe("Requested USD cents"),
  }),
  request_cancellation: lookup,
  escalate_to_human: z.strictObject({
    reason: z.enum(["ambiguous", "replacement", "partial", "other"]),
    reference: reference.optional(),
  }),
};
export const tools = {
  get_order: tool({
    description: "Look up one owned order using its numeric reference.",
    inputSchema: schemas.get_order,
  }),
  list_customer_orders: tool({
    description:
      "Summarize up to five owned orders including payment, return and refund state. Use for multi-order inquiries. Ask for one order via escalation before any action.",
    inputSchema: schemas.list_customer_orders,
  }),
  check_refund_eligibility: tool({
    description: "Read full refund eligibility. Does not take action.",
    inputSchema: schemas.check_refund_eligibility,
  }),
  request_refund: tool({
    description:
      "Submit a refund request for policy enforcement, including review if needed.",
    inputSchema: schemas.request_refund,
  }),
  request_cancellation: tool({
    description: "Submit a cancellation request for policy enforcement.",
    inputSchema: schemas.request_cancellation,
  }),
  escalate_to_human: tool({
    description:
      "Request manual follow-up only. Use for uncertain intent, replacements and partial refunds.",
    inputSchema: schemas.escalate_to_human,
  }),
};
type ToolName = keyof typeof schemas;
export type Invocation = {
  [K in ToolName]: { name: K; input: z.infer<(typeof schemas)[K]> };
}[ToolName];
export function validate(name: string, input: unknown): Invocation | null {
  if (!Object.hasOwn(schemas, name)) return null;
  const result = schemas[name as ToolName].safeParse(input);
  return result.success ? ({ name, input: result.data } as Invocation) : null;
}
export async function invoke(
  db: PostgresJsDatabase,
  ctx: Context,
  call: Invocation,
) {
  const owned = eq(orders.customerId, ctx.customerId);
  if (call.name === "list_customer_orders") {
    const page = await db
      .select({
        reference: orders.reference,
        product: orders.product,
        fulfillment: orders.fulfillment,
        payment: orders.payment,
        verifiedReturn: orders.verifiedReturn,
        refunded: sql<boolean>`${refunds.id} is not null`,
      })
      .from(orders)
      .leftJoin(refunds, eq(refunds.orderId, orders.id))
      .where(and(owned, gt(orders.reference, call.input.cursor ?? 0)))
      .orderBy(orders.reference)
      .limit(6);
    return {
      terminal: false,
      data: {
        orders: page.slice(0, 5),
        cursor: page.length > 5 ? page[4].reference : null,
      },
    };
  }
  if (call.name === "get_order" || call.name === "check_refund_eligibility") {
    const [row] = await db
      .select({
        ...getTableColumns(orders),
        refunded: sql<boolean>`${refunds.id} is not null`,
      })
      .from(orders)
      .leftJoin(refunds, eq(refunds.orderId, orders.id))
      .where(and(owned, eq(orders.reference, call.input.reference)));
    if (!row) return { terminal: false, data: { reason: "UNAVAILABLE" } };
    if (call.name === "get_order") {
      const {
        reference,
        product,
        currency,
        totalCents,
        paidCents,
        payment,
        fulfillment,
        verifiedReturn,
        refunded,
      } = row;
      return {
        terminal: false,
        data: {
          reference,
          product,
          currency,
          totalCents,
          paidCents,
          payment,
          fulfillment,
          verifiedReturn,
          refunded,
        },
      };
    }
    const [r] = await db
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.id, ctx.requestId),
          eq(requests.customerId, ctx.customerId),
        ),
      );
    if (!r) throw Error("Unavailable");
    const { decision, reason, proposal } = evaluate(r, row, {
      action: "refund",
      amount: row.paidCents,
    });
    return {
      terminal: false,
      data: { decision, reason, executable: !!proposal },
    };
  }
  const result = await submitAction(
    db,
    ctx,
    call.name === "request_refund"
      ? { action: "refund", ...call.input }
      : call.name === "request_cancellation"
        ? { action: "cancel", ...call.input }
        : { action: "manual", ...call.input },
  );
  const outcome = result.outcome as { reason?: string } | null;
  return {
    terminal: true,
    data: { status: result.status, reason: outcome?.reason ?? "RECORDED" },
  };
}
