import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { seed } from "../db/seed";
import { runAgent } from "./runner";

async function main() {
  const url = process.env.DATABASE_URL;
  if (
    !url ||
    new URL(url).hostname !== "127.0.0.1" ||
    new URL(url).port !== process.env.RESOLVE_DB_PORT ||
    new URL(url).pathname !== "/resolve"
  )
    throw Error("Use the local Docker demo database");
  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim())
    throw Error("Missing GOOGLE_GENERATIVE_AI_API_KEY in .env.local");
  const sql = postgres(url, { max: 2 });
  try {
    const db = drizzle(sql);
    const fixture = randomUUID();
    await seed(db, fixture);
    const [customer] =
      await sql`select id from customers where name='A' and fixture=${fixture}`;
    const result = await runAgent(db, customer.id, {
      message: "My keyboard arrived damaged. Please refund order 1043.",
      key: randomUUID(),
    });
    const [run] =
      await sql`select id,model,status,failure_code,recommendation from agent_runs where id=${result.runId}`;
    const trace =
      await sql`select sequence,tool,call_id,input,redacted_result,status,failure_code,ended_at from tool_calls where run_id=${run.id} order by sequence`;
    const proposals =
      await sql`select e.status,e.action,e.amount_cents,e.reason,o.reference from escalations e join orders o on o.id=e.order_id where e.run_id=${run.id}`;
    const [counts] =
      await sql`select count(*)::int as refunds from refunds f join orders o on o.id=f.order_id where o.customer_id=${customer.id} and o.reference=1043`;
    console.log(
      JSON.stringify(
        { fixture, result, run, trace, proposals, counts },
        null,
        2,
      ),
    );
    if (
      run.status !== "completed" ||
      result.status !== "pending_review" ||
      !trace.some(
        (t) =>
          t.tool === "request_refund" &&
          t.status === "completed" &&
          t.ended_at &&
          t.redacted_result.status === "pending_review",
      ) ||
      proposals.length !== 1 ||
      proposals[0].status !== "pending" ||
      proposals[0].reference !== 1043 ||
      proposals[0].reason !== "DAMAGE" ||
      proposals[0].amount_cents !== 12999 ||
      counts.refunds !== 0
    )
      throw Error("Live verification failed");
  } finally {
    await sql.end();
  }
}
main().catch((error) => {
  console.error(
    error.message?.startsWith("Missing GOOGLE")
      ? error.message
      : "Live verification failed. Check configuration and the recorded run status.",
  );
  process.exitCode = 1;
});
