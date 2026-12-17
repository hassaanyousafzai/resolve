import { Unavailable } from "./errors";
import { isDeepStrictEqual } from "node:util";
import { and, eq, gt, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import {
  audit,
  customers,
  escalations,
  orders,
  refunds,
  requests,
  runs,
} from "../db/schema";
import {
  evaluate,
  POLICY_VERSION,
  type Facts,
  type Action,
} from "../policies/store";
type DB = PostgresJsDatabase;
type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
type Request = typeof requests.$inferSelect;
type Actor = { actor: "agent" | "reviewer"; actorId: string };
export class Refused extends Error {
  constructor(
    readonly code: "INACTIVE_RUN" | "INVALID_DECISION",
    message: string,
  ) {
    super(message);
  }
}
const reference = z.int().positive().max(2147483647);
const input = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("refund"),
    reference,
    amount: z.number(),
  }),
  z.strictObject({ action: z.literal("cancel"), reference }),
  z.strictObject({
    action: z.literal("manual"),
    reference: reference.optional(),
    reason: z.string().trim().min(1).max(500),
  }),
]);
export const decision = z.strictObject({
  decision: z.enum(["approve", "reject", "refer"]),
  note: z.string().trim().max(2000).optional(),
});
export type Context = { customerId: string; requestId: string; runId: string };
// Only the server's authenticated session adapter supplies this argument.
export type Principal = {
  role: "customer" | "reviewer";
  id: string;
  fixture?: string;
};

async function atomic<T>(
  db: DB,
  actor: Actor,
  work: (tx: Tx, track: (id: string) => void) => Promise<T>,
) {
  let requestId: string | undefined;
  try {
    return await db.transaction(
      (tx) =>
        work(tx, (id) => {
          requestId = id;
        }),
      { isolationLevel: "read committed" },
    );
  } catch (error) {
    // No retry here. A connection failure during COMMIT has an uncertain outcome.
    if (requestId) {
      try {
        await db.insert(audit).values({
          ...actor,
          requestId,
          event:
            error instanceof Refused ? "attempt.refused" : "transaction.error",
          details:
            error instanceof Refused
              ? { reason: error.code }
              : { reconcile: true },
        });
      } catch (logError) {
        throw new AggregateError(
          [error, logError],
          "Transaction and failure audit failed",
        );
      }
    }
    throw error;
  }
}
async function facts(
  tx: Tx,
  customerId: string,
  target: number | string,
): Promise<Facts | null> {
  const [o] = await tx
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.customerId, customerId),
        typeof target === "number"
          ? eq(orders.reference, target)
          : eq(orders.id, target),
      ),
    )
    .for("update");
  if (!o) return null;
  // A separate statement gets a fresh snapshot after waiting on the order.
  const [refund] = await tx
    .select({ id: refunds.id })
    .from(refunds)
    .where(eq(refunds.orderId, o.id));
  const {
    id,
    reference,
    product,
    currency,
    totalCents,
    paidCents,
    payment,
    fulfillment,
    verifiedReturn,
    paymentFollowUp,
  } = o;
  return {
    id,
    reference,
    product,
    customerId,
    currency,
    totalCents,
    paidCents,
    payment,
    fulfillment,
    verifiedReturn,
    paymentFollowUp,
    refunded: !!refund,
  };
}
async function execute(
  tx: Tx,
  requestId: string,
  o: Facts,
  a: Action,
  actor: Actor,
) {
  if (a.action === "refund") {
    const rows = await tx
      .insert(refunds)
      .values({
        requestId,
        customerId: o.customerId,
        orderId: o.id,
        amount: a.amount,
        source: actor.actor === "reviewer" ? "reviewer" : "automatic",
      })
      .onConflictDoNothing({ target: refunds.orderId })
      .returning();
    return rows.length === 1;
  }
  const rows = await tx
    .update(orders)
    .set({
      fulfillment: "cancelled",
      cancelledAt: sql`clock_timestamp()`,
      paymentFollowUp: o.payment === "paid",
    })
    .where(
      and(
        eq(orders.id, o.id),
        eq(orders.customerId, o.customerId),
        eq(orders.fulfillment, "processing"),
      ),
    )
    .returning();
  return rows.length === 1;
}
async function finish(
  tx: Tx,
  r: Request,
  actor: Actor,
  status: Request["status"],
  reason: string,
  event: string,
  extra: Record<string, unknown> = {},
) {
  const outcome = { reason, ...extra };
  await tx
    .update(requests)
    .set({ status, outcome })
    .where(eq(requests.id, r.id));
  await tx.insert(audit).values({
    // now() predates any row-lock wait. Record when this event is written.
    createdAt: sql`clock_timestamp()`,
    ...actor,
    requestId: r.id,
    event,
    details: { from: r.status, to: status, ...outcome },
  });
  return { status, outcome };
}
function operation(o: Facts, a: Action) {
  return {
    ...a,
    orderId: o.id,
    currency: o.currency,
    paymentFollowUp: a.action === "cancel" && o.payment === "paid",
  };
}
export function submitAction(db: DB, ctx: Context, raw: z.input<typeof input>) {
  const cmd = input.parse(raw);
  const actor: Actor = { actor: "agent", actorId: ctx.runId };
  return atomic(db, actor, async (tx, track) => {
    const [r] = await tx
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.id, ctx.requestId),
          eq(requests.customerId, ctx.customerId),
        ),
      )
      .for("update");
    if (!r) throw new Unavailable();
    track(r.id);
    if (r.status !== "processing")
      return { status: r.status, outcome: r.outcome, replay: true };
    const [run] = await tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, ctx.runId),
          eq(runs.requestId, r.id),
          eq(runs.status, "running"),
          gt(runs.deadlineAt, sql`clock_timestamp()`),
        ),
      )
      .for("update");
    if (!run) throw new Refused("INACTIVE_RUN", "Inactive run");
    const o =
      cmd.reference === undefined
        ? null
        : await facts(tx, r.customerId, cmd.reference);
    // Waiting for the order can outlast the run. Check database time again.
    const [active] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(eq(runs.id, run.id), gt(runs.deadlineAt, sql`clock_timestamp()`)),
      );
    if (!active) throw new Refused("INACTIVE_RUN", "Inactive run");
    const attempt =
      cmd.action === "refund"
        ? { action: cmd.action, amount: cmd.amount }
        : { action: cmd.action };
    const result = evaluate(r, o, attempt);
    if (result.decision === "DENY" || (!o && cmd.reference !== undefined)) {
      return finish(
        tx,
        r,
        actor,
        "denied",
        result.decision === "DENY" ? result.reason : "UNAVAILABLE",
        "action.denied",
        o ? { orderId: o.id, action: cmd.action } : {},
      );
    }
    if (result.decision === "ALLOW") {
      if (!o) throw Error("Missing authorized order");
      if (!(await execute(tx, r.id, o, result.proposal, actor)))
        return finish(tx, r, actor, "denied", "CONFLICT", "action.denied");
      return finish(
        tx,
        r,
        actor,
        "executed",
        result.reason,
        cmd.action + ".executed",
        operation(o, result.proposal),
      );
    }
    const a = result.proposal;
    const [e] = await tx
      .insert(escalations)
      .values({
        requestId: r.id,
        runId: run.id,
        customerId: r.customerId,
        orderId: o?.id,
        action: a?.action,
        amount: a?.action === "refund" ? a.amount : null,
        policyVersion: POLICY_VERSION,
        evidence: {
          order: o,
          manualReason: cmd.action === "manual" ? cmd.reason : null,
        },
        reason: result.reason,
      })
      .returning();
    return finish(
      tx,
      r,
      actor,
      "pending_review",
      result.reason,
      "review.created",
      { escalationId: e.id, proposal: a && o ? operation(o, a) : null },
    );
  });
}
export async function decide(
  db: DB,
  principal: Principal,
  escalationId: string,
  raw: z.input<typeof decision>,
) {
  if (principal?.role !== "reviewer" || !principal.id?.trim())
    throw Error("Forbidden");
  const cmd = decision.parse(raw);
  const actor: Actor = { actor: "reviewer", actorId: principal.id };
  return atomic(db, actor, async (tx, track) => {
    const [e] = await tx
      .select()
      .from(escalations)
      .where(
        and(
          eq(escalations.id, escalationId),
          principal.fixture === undefined
            ? undefined
            : sql`exists(select 1 from ${customers} where ${customers.id}=${escalations.customerId} and ${customers.fixture}=${principal.fixture})`,
        ),
      )
      .for("update");
    if (!e) throw new Unavailable();
    track(e.requestId);
    const [r] = await tx
      .select()
      .from(requests)
      .where(eq(requests.id, e.requestId))
      .for("update");
    if (e.status !== "pending") {
      await tx.insert(audit).values({
        // now() predates any row-lock wait. Record when this event is written.
        createdAt: sql`clock_timestamp()`,
        ...actor,
        requestId: r.id,
        event: "review.conflict",
        details: { escalationId, attempt: cmd.decision, status: e.status },
      });
      return {
        conflict: true,
        decision: e.status,
        reviewer: e.reviewer,
        decidedAt: e.decidedAt,
        status: r.status,
        outcome: r.outcome,
      };
    }
    if (r.status !== "pending_review") throw Error("Inconsistent review");
    if (cmd.decision === "refer" ? e.action || !cmd.note : !e.action)
      throw new Refused("INVALID_DECISION", "Invalid decision");
    async function resolve(
      status: "approved" | "invalidated" | "referred" | "rejected",
      reason: string,
      operationDetails?: Record<string, unknown>,
    ) {
      const [row] = await tx
        .update(escalations)
        .set({
          status,
          reviewer: actor.actorId,
          decidedAt: sql`clock_timestamp()`,
          note: cmd.note,
        })
        .where(and(eq(escalations.id, e.id), eq(escalations.status, "pending")))
        .returning();
      if (!row) throw Error("Lost review lock");
      const result = await finish(
        tx,
        r,
        actor,
        status === "approved" ? "executed" : status,
        reason,
        status === "approved" ? e.action + ".executed" : "review." + status,
        {
          escalationId,
          decision: status,
          reviewer: row.reviewer,
          decidedAt: row.decidedAt,
          ...operationDetails,
        },
      );
      return {
        ...result,
        conflict: status === "invalidated",
        decision: status,
        reviewer: row.reviewer,
        decidedAt: row.decidedAt,
      };
    }
    if (cmd.decision === "refer") return resolve("referred", "MANUAL_HANDOFF");
    if (cmd.decision === "reject")
      return resolve("rejected", "REVIEWER_REJECTED");
    if (!e.orderId || !e.action) throw Error("Missing proposal");
    const o = await facts(tx, r.customerId, e.orderId);
    if (
      !o ||
      e.policyVersion !== POLICY_VERSION ||
      !isDeepStrictEqual(e.evidence, { order: o, manualReason: null })
    )
      return resolve("invalidated", "FACTS_CHANGED");
    const a: Action =
      e.action === "refund"
        ? { action: "refund", amount: e.amount! }
        : { action: "cancel" };
    const result = evaluate(r, o, a);
    if (
      result.decision !== "REQUIRE_APPROVAL" ||
      result.reason !== e.reason ||
      !isDeepStrictEqual(result.proposal, a)
    )
      return resolve("invalidated", "POLICY_CHANGED");
    if (!(await execute(tx, r.id, o, a, actor)))
      return resolve("invalidated", "CONFLICT");
    return resolve("approved", result.reason, operation(o, a));
  });
}
