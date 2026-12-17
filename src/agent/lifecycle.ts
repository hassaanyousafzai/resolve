import {
  Unavailable,
  SubmissionConflict,
  LimitExceeded,
} from "../services/errors";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  audit,
  calls,
  customers,
  escalations,
  orders,
  requests,
  runs,
} from "../db/schema";
import type { Context } from "../services/actions";
import { POLICY_VERSION } from "../policies/store";
import { z } from "zod";
export type DB = PostgresJsDatabase;
export const submission = z.strictObject({
  message: z.string().trim().min(1).max(4000),
  key: z.string().min(1).max(128),
  reference: z.int().positive().max(2147483647).optional(),
  confirmation: z
    .discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("refund"),
        amount: z.int().positive().max(2147483647),
      }),
      z.strictObject({ action: z.literal("cancel") }),
    ])
    .optional(),
});
export type Submission = z.input<typeof submission>;
export async function begin(
  db: DB,
  customerId: string,
  raw: Submission,
  model: string,
  timeoutMs: number,
  perMinute?: number,
) {
  const { key, ...body } = submission.parse(raw);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(body))
    .digest("hex");
  return db.transaction(async (tx) => {
    // Serialize admission only, never inference. NO KEY UPDATE permits FK checks.
    if (perMinute !== undefined) {
      await tx
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, customerId))
        .for("no key update");
      const [existing] = await tx
        .select({ fingerprint: requests.fingerprint })
        .from(requests)
        .where(and(eq(requests.customerId, customerId), eq(requests.key, key)));
      if (existing && existing.fingerprint !== fingerprint)
        throw new SubmissionConflict();
    }
    const order = body.reference
      ? (
          await tx
            .select({ id: orders.id })
            .from(orders)
            .where(
              and(
                eq(orders.customerId, customerId),
                eq(orders.reference, body.reference),
              ),
            )
        )[0]
      : undefined;
    if ((body.reference || body.confirmation) && !order)
      throw new Unavailable();
    const [request] = await tx
      .insert(requests)
      .values({
        customerId,
        key,
        fingerprint,
        message: body.message,
        selectedOrderId: order?.id,
        confirmedAt: body.confirmation ? new Date() : null,
        confirmedAction: body.confirmation?.action,
        confirmedAmount:
          body.confirmation?.action === "refund"
            ? body.confirmation.amount
            : null,
        status: "processing",
      })
      .onConflictDoNothing({ target: [requests.customerId, requests.key] })
      .returning();
    if (!request) {
      const [prior] = await tx
        .select({
          requestId: requests.id,
          fingerprint: requests.fingerprint,
          runId: runs.id,
        })
        .from(requests)
        .innerJoin(runs, eq(runs.requestId, requests.id))
        .where(and(eq(requests.customerId, customerId), eq(requests.key, key)));
      if (!prior || prior.fingerprint !== fingerprint)
        throw new SubmissionConflict();
      return {
        ctx: { customerId, requestId: prior.requestId, runId: prior.runId },
        replay: true,
        body,
      };
    }
    if (perMinute !== undefined) {
      const [usage] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(requests)
        .innerJoin(runs, eq(runs.requestId, requests.id))
        .where(
          and(
            eq(requests.customerId, customerId),
            sql`${runs.provider} in ('google', 'policy')`,
            sql`${runs.createdAt} > clock_timestamp() - interval '1 minute'`,
          ),
        );
      if (usage.count >= perMinute) throw new LimitExceeded();
    }
    // HTTP admission already holds the customer row. Only identical, explicitly
    // confirmed refunds can wait on an existing inference. Never share authority.
    const [leader] =
      perMinute !== undefined && order && body.confirmation?.action === "refund"
        ? await tx
            .select({ id: requests.id })
            .from(requests)
            .innerJoin(runs, eq(runs.requestId, requests.id))
            .where(
              and(
                eq(requests.customerId, customerId),
                eq(requests.selectedOrderId, order.id),
                eq(requests.fingerprint, fingerprint),
                eq(requests.status, "processing"),
                eq(runs.provider, "google"),
                eq(runs.status, "running"),
                sql`${runs.deadlineAt}>clock_timestamp()`,
              ),
            )
            .limit(1)
        : [];
    const [run] = await tx
      .insert(runs)
      .values({
        requestId: request.id,
        provider: leader
          ? "policy"
          : model === "demo-example"
            ? "example"
            : "google",
        model: leader ? "concurrent-refund-check" : model,
        deadlineAt: sql`clock_timestamp()+${timeoutMs} * interval '1 millisecond'`,
      })
      .returning();
    if (leader)
      await tx.insert(audit).values({
        createdAt: sql`clock_timestamp()`,
        actor: "system",
        actorId: run.id,
        requestId: request.id,
        event: "refund.concurrent",
        details: { priorRequestId: leader.id },
      });
    return {
      ctx: { customerId, requestId: request.id, runId: run.id },
      leaderId: leader?.id,
      replay: false,
      body,
    };
  });
}
export type Failure =
  | "TIMEOUT"
  | "PROVIDER_ERROR"
  | "INVALID_CALL"
  | "NO_DISPOSITION"
  | "TOOL_LIMIT"
  | "STEP_LIMIT"
  | "TOOL_ERROR"
  | "DUPLICATE_CALL";
// Replays can recover an expired run but must never terminate an active worker.
export async function reconcile(
  db: DB,
  ctx: Context,
  mode: "finish" | "replay",
  failure?: Failure,
) {
  return db.transaction(async (tx) => {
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
    const [run] = await tx
      .select({
        status: runs.status,
        expired: sql<boolean>`${runs.deadlineAt} <= clock_timestamp()`,
      })
      .from(runs)
      .where(and(eq(runs.requestId, r.id), eq(runs.id, ctx.runId)))
      .for("update");
    if (!run) throw new Unavailable();
    if (run.status === "running" && (mode === "finish" || run.expired)) {
      const code =
        failure ??
        (run.expired
          ? "TIMEOUT"
          : r.status === "processing"
            ? "NO_DISPOSITION"
            : null);
      if (r.status === "processing") {
        const [e] = await tx
          .insert(escalations)
          .values({
            requestId: r.id,
            customerId: r.customerId,
            runId: ctx.runId,
            orderId: r.selectedOrderId,
            evidence: { failure: code },
            reason: "AGENT_FAILURE",
            policyVersion: POLICY_VERSION,
          })
          .returning();
        r.status = "pending_review";
        r.outcome = {
          reason: "AGENT_FAILURE",
          proposal: null,
          escalationId: e.id,
        };
        await tx
          .update(requests)
          .set({ status: r.status, outcome: r.outcome })
          .where(eq(requests.id, r.id));
        await tx.insert(audit).values({
          createdAt: sql`clock_timestamp()`,
          requestId: r.id,
          actor: "system",
          actorId: ctx.runId,
          event: "review.created",
          details: {
            from: "processing",
            to: r.status,
            failure: code,
            escalationId: e.id,
          },
        });
      }
      await tx
        .update(calls)
        .set({
          status: "failed",
          failureCode: code ?? "INTERRUPTED",
          endedAt: sql`clock_timestamp()`,
        })
        .where(and(eq(calls.runId, ctx.runId), eq(calls.status, "running")));
      const [review] = await tx
        .select({
          action: escalations.action,
          reason: escalations.reason,
          amount: escalations.amount,
        })
        .from(escalations)
        .where(eq(escalations.requestId, r.id));
      await tx
        .update(runs)
        .set({
          status: code ? "failed" : "completed",
          failureCode: code,
          endedAt: sql`clock_timestamp()`,
          recommendation: review
            ? { status: "pending_review", ...review }
            : { status: r.status, outcome: r.outcome },
        })
        .where(eq(runs.id, ctx.runId));
    }
    return {
      requestId: r.id,
      runId: ctx.runId,
      status: r.status,
      outcome: r.outcome,
    };
  });
}
