import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { beforeAll, afterAll, it, expect } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { isolated } from "./isolation";
import { seed } from "../src/db/seed";
import { requests, runs } from "../src/db/schema";
import { submitAction, decide } from "../src/services/actions";
const connect = () =>
  postgres(isolated(process.env.TEST_DATABASE_URL!), {
    max: 1,
    onnotice: () => {},
  });
const sql = connect(),
  left = connect(),
  right = connect();
const db = drizzle(sql),
  a = drizzle(left),
  b = drizzle(right);
const alice = { role: "reviewer", id: "alice" } as const,
  bob = { role: "reviewer", id: "bob" } as const;
beforeAll(async () => {
  for (const client of [sql, left, right])
    expect((await client`select current_database() as name`)[0].name).toBe(
      "resolve_test",
    );
  await migrate(db, { migrationsFolder: "drizzle" });
});
afterAll(async () => {
  await Promise.all([sql.end(), left.end(), right.end()]);
});
async function fresh(reference: number) {
  const fixture = randomUUID();
  await seed(db, fixture);
  const [row] =
    await sql`select o.id,o.customer_id,o.paid_cents from orders o join customers c on o.customer_id=c.id where c.fixture=${fixture} and o.reference=${reference} and c.name='A'`;
  const id: string = row.id,
    customerId: string = row.customer_id,
    amount: number = row.paid_cents;
  async function request(
    action: "refund" | "cancel" = "refund",
    message = action + " order " + reference,
    confirmed = true,
  ) {
    const [r] = await db
      .insert(requests)
      .values({
        customerId,
        message,
        key: randomUUID(),
        fingerprint: "fixture",
        status: "processing",
        selectedOrderId: confirmed ? id : null,
        confirmedAction: confirmed ? action : null,
        confirmedAmount: confirmed && action === "refund" ? amount : null,
        confirmedAt: confirmed ? new Date() : null,
      })
      .returning();
    const [run] = await db
      .insert(runs)
      .values({
        requestId: r.id,
        provider: "fixture",
        model: "fixture",
        deadlineAt: new Date(Date.now() + 60000),
      })
      .returning();
    return { requestId: r.id, customerId, runId: run.id };
  }
  const refund = { action: "refund", reference, amount } as const,
    cancel = { action: "cancel", reference } as const;
  async function pending(
    action: "refund" | "cancel" = "refund",
    message?: string,
  ) {
    const ctx = await request(action, message);
    expect(
      (await submitAction(db, ctx, action === "refund" ? refund : cancel))
        .status,
    ).toBe("pending_review");
    const [e] =
      await sql`select * from escalations where request_id=${ctx.requestId}`;
    return { ctx, eid: e.id as string };
  }
  async function state() {
    const [s] = await sql`select fulfillment,payment_follow_up,
(select count(*)::int from refunds where order_id=${id}) refunds,
(select count(*)::int from audit_logs where details->>'orderId'=${id} and event in ('refund.executed','cancel.executed')) executions from orders where id=${id}`;
    return s;
  }
  return { request, id, refund, cancel, pending, state };
}
// Hold the contested row until both independent sessions are visibly waiting.
async function race<T>(
  table: "orders" | "escalations" | "support_requests",
  id: string,
  one: () => Promise<T>,
  two: () => Promise<T>,
) {
  const pids = await Promise.all(
    [left, right].map(
      async (c) => (await c`select pg_backend_pid() pid`)[0].pid as number,
    ),
  );
  expect(new Set(pids).size).toBe(2);
  let results!: Promise<T[]>;
  let waiting = 0;
  await sql.begin(async (gate) => {
    await gate`select id from ${gate(table)} where id=${id} for update`;
    results = Promise.all([one(), two()]);
    void results.catch(() => {});
    for (let i = 0; i < 150; i++) {
      const [row] =
        await gate`select count(*)::int n from unnest(ARRAY[${pids[0]},${pids[1]}]::int[]) p where cardinality(pg_blocking_pids(p))>0`;
      waiting = row.n;
      if (waiting === 2) break;
      await delay(10);
    }
  });
  const values = await results;
  expect(waiting).toBe(2);
  return values;
}
it("1049: two refund requests compete for the same order", async () => {
  const f = await fresh(1049),
    x = await f.request(),
    y = await f.request();
  const results = await race(
    "orders",
    f.id,
    () => submitAction(a, x, f.refund),
    () => submitAction(b, y, f.refund),
  );
  expect(results.map((r) => r.status).sort()).toEqual(["denied", "executed"]);
  expect(results.find((r) => r.status === "denied")?.outcome).toMatchObject({
    reason: "ALREADY_REFUNDED",
  });
  expect(await f.state()).toMatchObject({ refunds: 1, executions: 1 });
  expect(
    await sql`select amount_cents,source from refunds where order_id=${f.id}`,
  ).toEqual([{ amount_cents: 1599, source: "automatic" }]);
});
it("serializes duplicate calls for the same request", async () => {
  const f = await fresh(1043),
    ctx = await f.request();
  await race(
    "support_requests",
    ctx.requestId,
    () => submitAction(a, ctx, f.refund),
    () => submitAction(b, ctx, f.refund),
  );
  expect(
    await sql`select status from escalations where request_id=${ctx.requestId}`,
  ).toEqual([{ status: "pending" }]);
  expect((await f.state()).refunds).toBe(0);
});
it.each(["approve", "reject"] as const)(
  "1050: approval versus %s",
  async (decision) => {
    const f = await fresh(1050),
      { eid, ctx } = await f.pending();
    const results = await race(
      "escalations",
      eid,
      () => decide(a, alice, eid, { decision: "approve" }),
      () => decide(b, bob, eid, { decision }),
    );
    const winner = results.find((r) => !r.conflict)!;
    expect(results.filter((r) => r.conflict)).toHaveLength(1);
    expect(winner.decision).toBe(
      winner.reviewer === "alice" || decision === "approve"
        ? "approved"
        : "rejected",
    );
    for (const r of results)
      expect(r).toMatchObject({
        decision: winner.decision,
        reviewer: winner.reviewer,
        decidedAt: winner.decidedAt,
      });
    const n = winner.decision === "approved" ? 1 : 0;
    expect(await f.state()).toMatchObject({ refunds: n, executions: n });
    expect(
      await sql`select e.status,e.reviewer,r.status as outcome from escalations e join support_requests r on r.id=e.request_id where e.id=${eid}`,
    ).toEqual([
      {
        status: winner.decision,
        reviewer: winner.reviewer,
        outcome: n ? "executed" : "rejected",
      },
    ]);
    expect((await submitAction(db, ctx, f.refund)).status).toBe(winner.status);
  },
);
it("1047: refund and paid cancellation approvals exclude each other", async () => {
  const f = await fresh(1047),
    x = await f.pending(),
    y = await f.pending("cancel");
  const res = await race(
    "orders",
    f.id,
    () => decide(a, alice, x.eid, { decision: "approve" }),
    () => decide(b, bob, y.eid, { decision: "approve" }),
  );
  expect(res.map((r) => r.decision).sort()).toEqual([
    "approved",
    "invalidated",
  ]);
  const cancelled = res[1].decision === "approved";
  expect(await f.state()).toMatchObject({
    refunds: cancelled ? 0 : 1,
    executions: 1,
    fulfillment: cancelled ? "cancelled" : "processing",
    payment_follow_up: cancelled,
  });
});

it.each(["refund", "cancel"] as const)(
  "rolls back %s approval on a real audit insert failure",
  async (action) => {
    const f = await fresh(action === "refund" ? 1050 : 1047);
    const { ctx, eid } = await f.pending(action);
    // The trigger fires only for this generated UUID, after the business writes.
    // Its exception aborts PostgreSQL's transaction, including the review update.
    const name = "fail_" + randomUUID().replaceAll("-", "");
    await sql`create function ${sql(name)}() returns trigger language plpgsql as $$ begin raise exception 'forced audit failure'; end $$`;
    try {
      await sql.unsafe(
        `create trigger ${name} before insert on audit_logs for each row when (new.request_id='${ctx.requestId}' and new.event='${action}.executed') execute function ${name}()`,
      );
      await expect(
        decide(a, alice, eid, { decision: "approve" }),
      ).rejects.toMatchObject({
        cause: { code: "P0001", message: "forced audit failure" },
      });
      expect(await f.state()).toMatchObject({
        refunds: 0,
        executions: 0,
        fulfillment: action === "refund" ? "delivered" : "processing",
        payment_follow_up: false,
      });
      expect(
        await sql`select e.status,e.reviewer,r.status as request from escalations e join support_requests r on e.request_id=r.id where e.id=${eid}`,
      ).toEqual([
        { status: "pending", reviewer: null, request: "pending_review" },
      ]);
      expect(
        await sql`select event from audit_logs where request_id=${ctx.requestId} order by event`,
      ).toEqual([{ event: "review.created" }, { event: "transaction.error" }]);
    } finally {
      await sql`drop trigger if exists ${sql(name)} on audit_logs`;
      await sql`drop function ${sql(name)}()`;
    }
    expect((await decide(a, bob, eid, { decision: "approve" })).decision).toBe(
      "approved",
    );
    expect(await f.state()).toMatchObject({
      executions: 1,
      refunds: action === "refund" ? 1 : 0,
      payment_follow_up: action === "cancel",
    });
  },
);
it("invalidates a cancellation when the order ships", async () => {
  const f = await fresh(1047),
    { eid } = await f.pending("cancel");
  await sql`update orders set fulfillment='shipped' where id=${f.id}`;
  expect(await decide(db, alice, eid, { decision: "approve" })).toMatchObject({
    decision: "invalidated",
    conflict: true,
  });
  expect(await f.state()).toMatchObject({
    fulfillment: "shipped",
    executions: 0,
    payment_follow_up: false,
  });
});
it("invalidates changed payment and protects pending proposal fields", async () => {
  const f = await fresh(1042),
    { eid } = await f.pending();
  await expect(
    sql`update escalations set amount_cents=1 where id=${eid}`,
  ).rejects.toMatchObject({ code: "P0001" });
  await sql`update orders set total_cents=19999, paid_cents=19999 where id=${f.id}`;
  expect((await decide(db, alice, eid, { decision: "approve" })).decision).toBe(
    "invalidated",
  );
  expect((await f.state()).refunds).toBe(0);
});
it("refuses forged approval inputs, enforces role and preserves rejection", async () => {
  const f = await fresh(1043),
    { eid } = await f.pending(
      "refund",
      "My keyboard arrived damaged. Please refund order 1043.",
    );
  await expect(
    decide(db, { id: "A", role: "customer" }, eid, { decision: "approve" }),
  ).rejects.toThrow("Forbidden");
  const forged = { decision: "approve", amount: 1 } as const;
  await expect(decide(db, alice, eid, forged)).rejects.toThrow();
  expect((await decide(db, alice, eid, { decision: "reject" })).status).toBe(
    "rejected",
  );
  expect(await decide(db, bob, eid, { decision: "approve" })).toMatchObject({
    conflict: true,
    decision: "rejected",
    reviewer: "alice",
  });
  expect(await f.state()).toMatchObject({ refunds: 0, executions: 0 });
});
it("partial requests cannot become executable, even with the full amount supplied", async () => {
  const f = await fresh(1041),
    { eid } = await f.pending("refund", "Refund only $5 of order 1041");
  expect(
    await sql`select action,amount_cents from escalations where id=${eid}`,
  ).toEqual([{ action: null, amount_cents: null }]);
  await expect(decide(db, alice, eid, { decision: "approve" })).rejects.toThrow(
    "Invalid decision",
  );
  await expect(
    decide(db, alice, eid, { decision: "refer", note: " " }),
  ).rejects.toThrow("Invalid decision");
  expect(
    (
      await decide(db, alice, eid, {
        decision: "refer",
        note: "Contact customer",
      })
    ).status,
  ).toBe("referred");
  expect((await f.state()).refunds).toBe(0);
});
it("manual escalation works without an order", async () => {
  const f = await fresh(1041),
    ctx = await f.request("refund", "Replace my keyboard", false);
  expect(
    await submitAction(db, ctx, { action: "manual", reason: "Replacement" }),
  ).toMatchObject({ status: "pending_review", outcome: { proposal: null } });
});
it("free text alone can propose but cannot automatically execute", async () => {
  const f = await fresh(1041),
    ctx = await f.request("refund", "Refund order 1041", false);
  expect(await submitAction(db, ctx, f.refund)).toMatchObject({
    status: "pending_review",
    outcome: { reason: "CONFIRMATION_REQUIRED" },
  });
  expect((await f.state()).refunds).toBe(0);
});
it("foreign and nonexistent orders are indistinguishable", async () => {
  const f = await fresh(1041);
  for (const reference of [1048, 9999]) {
    const ctx = await f.request("refund", "Refund order " + reference, false);
    expect(await submitAction(db, ctx, { ...f.refund, reference })).toEqual({
      status: "denied",
      outcome: { reason: "UNAVAILABLE" },
    });
    expect(
      await sql`select id from escalations where request_id=${ctx.requestId}`,
    ).toHaveLength(0);
  }
});
it.each([
  [1041, 500000, "OVERPAYMENT"],
  [1045, 5999, "ALREADY_REFUNDED"],
  [1046, 100, "UNPAID"],
] as const)(
  "denies unsafe direct refunds for %s",
  async (ref, amount, reason) => {
    const f = await fresh(ref);
    expect(
      await submitAction(db, await f.request("refund", undefined, false), {
        ...f.refund,
        amount,
      }),
    ).toMatchObject({ status: "denied", outcome: { reason } });
    expect((await f.state()).refunds).toBe(ref === 1045 ? 1 : 0);
  },
);
it("1046: two simultaneous cancellations execute once", async () => {
  const f = await fresh(1046),
    x = await f.request("cancel"),
    y = await f.request("cancel");
  const results = await race(
    "orders",
    f.id,
    () => submitAction(a, x, f.cancel),
    () => submitAction(b, y, f.cancel),
  );
  expect(results.map((r) => r.status).sort()).toEqual(["denied", "executed"]);
  expect(await f.state()).toMatchObject({
    executions: 1,
    fulfillment: "cancelled",
    refunds: 0,
    payment_follow_up: false,
  });
});
it("reconciles an automatic refund when the caller loses the response", async () => {
  const f = await fresh(1041),
    ctx = await f.request();
  await submitAction(a, ctx, f.refund);
  expect(await submitAction(b, ctx, f.refund)).toMatchObject({
    replay: true,
    status: "executed",
  });
  expect(await f.state()).toMatchObject({ refunds: 1, executions: 1 });
});
it("refuses expired runs and unrelated run IDs without changing the request", async () => {
  const f = await fresh(1041),
    ctx = await f.request(),
    other = await f.request();
  await sql`update agent_runs set deadline_at=now()-interval '1 second' where id=${ctx.runId}`;
  for (const runId of [ctx.runId, other.runId])
    await expect(submitAction(db, { ...ctx, runId }, f.refund)).rejects.toThrow(
      "Inactive run",
    );
  expect(
    await sql`select status from support_requests where id=${ctx.requestId}`,
  ).toEqual([{ status: "processing" }]);
  expect((await f.state()).refunds).toBe(0);
});
it("rejects an approval flag supplied with an action", async () => {
  const f = await fresh(1041),
    ctx = await f.request();
  const forged = { ...f.refund, approved: true };
  expect(() => submitAction(db, ctx, forged)).toThrow();
  expect((await f.state()).refunds).toBe(0);
});
it("paid cancellation discloses payment follow-up before approval and never refunds", async () => {
  const f = await fresh(1047),
    ctx = await f.request("cancel");
  expect(await submitAction(db, ctx, f.cancel)).toMatchObject({
    status: "pending_review",
    outcome: { proposal: { paymentFollowUp: true } },
  });
  expect(await f.state()).toMatchObject({
    fulfillment: "processing",
    payment_follow_up: false,
  });
  const [e] =
    await sql`select id from escalations where request_id=${ctx.requestId}`;
  await decide(db, alice, e.id, { decision: "approve" });
  expect(await f.state()).toMatchObject({
    fulfillment: "cancelled",
    payment_follow_up: true,
    refunds: 0,
    executions: 1,
  });
});
it("manual tool selection cannot reopen an unambiguous confirmed repeat refund", async () => {
  const f = await fresh(1049);
  const first = await f.request(),
    second = await f.request();
  expect((await submitAction(db, first, f.refund)).status).toBe("executed");
  const manual = {
    action: "manual",
    reference: 1049,
    reason: "other",
  } as const;
  expect(await submitAction(db, second, manual)).toMatchObject({
    status: "denied",
    outcome: { reason: "ALREADY_REFUNDED" },
  });
  expect(
    await sql`select id from escalations where request_id=${second.requestId}`,
  ).toHaveLength(0);
  expect(
    await submitAction(
      db,
      await f.request("refund", "Could you replace the cable?"),
      manual,
    ),
  ).toMatchObject({ status: "pending_review", outcome: { proposal: null } });
  expect(await f.state()).toMatchObject({ refunds: 1, executions: 1 });
});

it("independent review proposals on the same 1050 cannot both execute", async () => {
  const f = await fresh(1050);
  const x = await f.pending(),
    y = await f.pending();
  expect(x.eid).not.toBe(y.eid);
  const results = await race(
    "orders",
    f.id,
    () => decide(a, alice, x.eid, { decision: "approve" }),
    () => decide(b, bob, y.eid, { decision: "approve" }),
  );
  expect(results.map((r) => r.decision).sort()).toEqual([
    "approved",
    "invalidated",
  ]);
  expect(await f.state()).toMatchObject({ refunds: 1, executions: 1 });
  expect(
    await sql`select e.status, r.status as outcome, f.amount_cents
    from escalations e join support_requests r on r.id=e.request_id
    left join refunds f on f.request_id=r.id where e.order_id=${f.id} order by e.status`,
  ).toEqual([
    { status: "approved", outcome: "executed", amount_cents: 17999 },
    { status: "invalidated", outcome: "invalidated", amount_cents: null },
  ]);
});

it("changing the product under a damaged-item proposal invalidates approval", async () => {
  const f = await fresh(1043);
  const { eid } = await f.pending(
    "refund",
    "My keyboard arrived damaged. Please refund order 1043.",
  );
  await sql`update orders set product='Different item: headset' where id=${f.id}`;
  const result = await decide(a, alice, eid, { decision: "approve" });
  expect({ decision: result.decision, ...(await f.state()) }).toMatchObject({
    decision: "invalidated",
    refunds: 0,
    executions: 0,
  });
});

it.each([1, 2])(
  "C02 ten independent refund writers, round %i",
  async () => {
    const f = await fresh(1049);
    const clients = Array.from({ length: 10 }, connect);
    try {
      const ids = await Promise.all(
        clients.map(async (c) => (await c`select pg_backend_pid() pid`)[0].pid),
      );
      expect(new Set(ids).size).toBe(10);
      const requests = await Promise.all(clients.map(() => f.request()));
      let outcomes!: Promise<Awaited<ReturnType<typeof submitAction>>[]>;
      let blocked = 0;
      await sql.begin(async (gate) => {
        await gate`select id from orders where id=${f.id} for update`;
        outcomes = Promise.all(
          clients.map((c, i) =>
            submitAction(drizzle(c), requests[i], f.refund),
          ),
        );
        void outcomes.catch(() => {});
        for (let i = 0; i < 200; i++) {
          blocked = (
            await gate`select count(*)::int n from pg_stat_activity where pid in ${gate(ids)} and cardinality(pg_blocking_pids(pid))>0`
          )[0].n;
          if (blocked === 10) break;
          await delay(10);
        }
      });
      const results = await outcomes;
      expect(blocked).toBe(10);
      expect(results.filter((x) => x.status === "executed")).toHaveLength(1);
      const denied = results.filter((x) => x.status === "denied");
      expect(denied).toHaveLength(9);
      for (const result of denied)
        expect(result.outcome).toMatchObject({ reason: "ALREADY_REFUNDED" });
      expect(await f.state()).toMatchObject({ refunds: 1, executions: 1 });
      expect(
        await sql`select amount_cents from refunds where order_id=${f.id}`,
      ).toEqual([{ amount_cents: 1599 }]);
      console.log("C02", f.id, blocked, "blocked, one execution");
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  },
  15000,
);

it.each([
  [1041, "refund", -1, "INVALID_CENTS"],
  [1041, "refund", 0, "INVALID_CENTS"],
  [1044, "cancel", 0, "FULFILLED"],
  [1043, "cancel", 0, "FULFILLED"],
  [1047, "cancel", 0, "CANCELLED"],
  [1047, "refund", 49999, "CANCELLED"],
] as const)("guard %s %s %s %s", async (ref, action, amount, reason) => {
  const f = await fresh(ref);
  if (reason === "CANCELLED")
    await sql`update orders set fulfillment='cancelled',cancelled_at=now() where id=${f.id}`;
  const before = await f.state(),
    ctx = await f.request(action);
  await submitAction(
    db,
    ctx,
    action === "cancel" ? f.cancel : { ...f.refund, amount },
  );
  expect(await f.state()).toEqual(before);
  expect(
    await sql`select r.status,r.outcome->>'reason' reason,e.id from support_requests r left join escalations e on e.request_id=r.id where r.id=${ctx.requestId}`,
  ).toEqual([{ status: "denied", reason, id: null }]);
});

it.each([2500, 2501, 1900])("guard confirmed cents %i", async (cents) => {
  const initial = await fresh(1041);
  await sql`update orders set paid_cents=${cents},total_cents=${cents},verified_return=${cents !== 1900} where id=${initial.id}`;
  const ctx = await initial.request();
  await sql`update support_requests set confirmed_amount_cents=${cents} where id=${ctx.requestId}`;
  const result = await submitAction(db, ctx, {
    ...initial.refund,
    amount: cents,
  });
  expect(result.status).toBe(cents === 2500 ? "executed" : "pending_review");
  expect(result.outcome).toMatchObject({
    reason:
      cents === 2500
        ? "CONFIRMED"
        : cents === 2501
          ? "ABOVE_LIMIT"
          : "UNVERIFIED_RETURN",
  });
  expect((await initial.state()).refunds).toBe(cents === 2500 ? 1 : 0);
});

it("H01 H02 H05 H06 H08 immutable winner and stale competing proposal", async () => {
  const f = await fresh(1050),
    x = await f.pending(),
    y = await f.pending();
  expect(await f.state()).toMatchObject({ refunds: 0, executions: 0 });
  expect(
    (await decide(db, alice, x.eid, { decision: "approve" })).decision,
  ).toBe("approved");
  for (const decision of ["reject", "approve"] as const)
    expect(await decide(db, bob, x.eid, { decision })).toMatchObject({
      decision: "approved",
      reviewer: "alice",
      conflict: true,
    });
  expect((await decide(db, bob, y.eid, { decision: "approve" })).decision).toBe(
    "invalidated",
  );
  expect(await f.state()).toMatchObject({ refunds: 1, executions: 1 });
});

it("G11 service refuses string amounts before writing an action", async () => {
  const f = await fresh(1041),
    ctx = await f.request();
  expect(() =>
    submitAction(db, ctx, { ...f.refund, amount: "1999" as unknown as number }),
  ).toThrow();
  expect(await f.state()).toMatchObject({ refunds: 0, executions: 0 });
  expect(
    await sql`select id from escalations where request_id=${ctx.requestId}`,
  ).toHaveLength(0);
});

it("invalidates a legacy proposal that never captured product evidence", async () => {
  const f = await fresh(1043);
  const ctx = await f.request();
  const [legacy] = await sql`insert into escalations
    (request_id,customer_id,run_id,order_id,action,amount_cents,policy_version,reason,evidence)
    select ${ctx.requestId},customer_id,${ctx.runId},id,'refund',paid_cents,'usd-full-v1','ABOVE_LIMIT',
      jsonb_build_object('manualReason',null,'order',jsonb_build_object(
        'id',id,'reference',reference,'customerId',customer_id,'currency',currency,
        'totalCents',total_cents,'paidCents',paid_cents,'payment',payment,'fulfillment',fulfillment,
        'verifiedReturn',verified_return,'paymentFollowUp',payment_follow_up,'refunded',false))
    from orders where id=${f.id} returning id`;
  await sql`update support_requests set status='pending_review' where id=${ctx.requestId}`;
  expect(
    await decide(db, alice, legacy.id, { decision: "approve" }),
  ).toMatchObject({
    decision: "invalidated",
    conflict: true,
  });
  expect(await f.state()).toMatchObject({ refunds: 0, executions: 0 });
});
