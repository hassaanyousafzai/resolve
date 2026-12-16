import assert from "node:assert/strict";
import type postgres from "postgres";

// Correlate by order UUID, not the human reference shared by every fixture.
export async function verifyEvidence(sql: postgres.Sql, fixture: string) {
  const grouped = await sql`
select o.reference, count(f.id)::int refunds,
coalesce(sum(f.amount_cents),0)::int cents,
(select count(*)::int from audit_logs a join support_requests r on r.id=a.request_id
 where r.customer_id=o.customer_id and a.details->>'orderId'=o.id::text and a.event='refund.executed') events
from orders o join customers c on c.id=o.customer_id
left join refunds f on f.order_id=o.id where c.fixture=${fixture}
group by o.id order by o.reference`;
  assert.deepEqual(
    grouped.map((o) => o.reference),
    Array.from({ length: 10 }, (_, i) => 1041 + i),
  );
  for (const row of grouped) {
    assert.ok(row.refunds <= 1);
    assert.equal(row.events, row.refunds);
  }
  const rows = await sql`
select r.id,r.status,r.outcome->>'action' as action,r.outcome->>'reason' as reason,
g.status as run,g.recommendation,g.failure_code,e.status as decision,e.reviewer,e.decided_at,
e.action as proposal,e.note,f.amount_cents,r.outcome->>'amount' as amount,
(select array_agg(a.event) from audit_logs a where a.request_id=r.id) events,
(select count(*)::int from tool_calls t where t.run_id=g.id and (t.ended_at is null or t.status='running')) unfinished
from support_requests r join customers c on c.id=r.customer_id
left join agent_runs g on g.request_id=r.id
left join escalations e on e.request_id=r.id
left join refunds f on f.request_id=r.id
where c.fixture=${fixture}`;
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  for (const r of rows) {
    assert.equal(r.unfinished, 0);
    if (r.run) {
      assert.ok(["completed", "failed"].includes(r.run));
      assert.ok(r.recommendation);
      if (r.run === "failed") assert.ok(r.failure_code);
      assert.ok(r.reason);
    } else
      assert.equal(
        r.amount_cents,
        5999,
        "Only the historical refund has no run",
      );
    if (r.decision) {
      assert.ok(r.events.includes("review.created"));
      assert.equal(r.recommendation.status, "pending_review");
      assert.equal(
        r.status,
        r.decision === "pending"
          ? "pending_review"
          : r.decision === "approved"
            ? "executed"
            : r.decision,
      );
      if (r.decision !== "pending") assert.ok(r.reviewer && r.decided_at);
      if (r.decision === "referred") assert.ok(!r.proposal && r.note.trim());
      if (!["approved", "pending"].includes(r.decision))
        assert.ok(r.events.includes("review." + r.decision));
    } else assert.ok(["denied", "executed"].includes(r.status));
    if (r.status === "denied") assert.ok(r.events.includes("action.denied"));
    if (r.status === "executed") {
      assert.ok(r.events.includes(r.action + ".executed"));
      if (r.action === "refund") assert.equal(r.amount_cents, Number(r.amount));
    } else assert.equal(r.amount_cents, null);
  }
  console.log(
    JSON.stringify({
      fixture,
      requests: rows.length,
      refunded: grouped.filter((o) => o.refunds),
      decisions: rows
        .filter((r) => r.decision && r.decision !== "pending")
        .map((r) => [r.decision, r.reviewer]),
    }),
  );
}
