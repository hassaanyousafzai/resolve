import { and, eq } from "drizzle-orm";
import { customers } from "./schema";
import { begin, reconcile, type DB } from "../agent/lifecycle";
import { trace } from "../agent/runner";

// Explicit, repeatable walkthrough data. These calls run the real services
// without contacting a provider or authorizing any automatic action.
export async function examples(db: DB, fixture: string) {
  const [owner] = await db
    .select()
    .from(customers)
    .where(and(eq(customers.fixture, fixture), eq(customers.name, "A")));
  if (!owner) throw Error("Seed orders first");
  const cases = [
    [1044, "Please cancel order 1044.", "request_cancellation", 0],
    [1042, "Refund order 1042.", "request_refund", 24999],
    [
      1041,
      "Can you replace my desk mat? The corners are curling.",
      "escalate_to_human",
      0,
    ],
    [1047, "Please cancel order 1047.", "request_cancellation", 0],
    [
      1043,
      "My keyboard arrived damaged. Please refund order 1043.",
      "request_refund",
      12999,
    ],
  ] as const;
  for (const [reference, message, tool, amount] of cases) {
    const { ctx, replay } = await begin(
      db,
      owner.id,
      { key: "example-" + reference, message, reference },
      "demo-example",
      45000,
    );
    if (replay) continue;
    let sequence = 0;
    const record = (toolName: string, input: object) =>
      trace(
        db,
        ctx,
        { toolName, input, toolCallId: "example-" + ++sequence },
        sequence,
      );
    await record("get_order", { reference });
    if (amount) await record("check_refund_eligibility", { reference });
    await record(
      tool,
      amount
        ? { reference, amount }
        : tool === "escalate_to_human"
          ? { reference, reason: "replacement" }
          : { reference },
    );
    await reconcile(db, ctx, "finish");
  }
}
