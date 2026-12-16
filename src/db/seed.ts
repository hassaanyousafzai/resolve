import { createHash } from "node:crypto";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { and, eq } from "drizzle-orm";
import { customers, orders, requests, refunds, audit } from "./schema";
const fixtures = [
  [1041, "Desk mat", 1999, "delivered", true],
  [1042, "Monitor", 24999, "delivered", false],
  [1043, "Mechanical keyboard", 12999, "delivered", false],
  [1044, "Webcam", 8999, "shipped", false],
  [1045, "USB hub", 5999, "delivered", true],
  [1046, "Laptop stand", 3999, "processing", false],
  [1047, "Tablet", 49999, "processing", false],
  [1048, "Headphones", 9999, "delivered", false],
  [1049, "USB cable", 1599, "delivered", true],
  [1050, "Speakers", 17999, "delivered", false],
] as const;
export async function seed(db: PostgresJsDatabase, fixture = "demo") {
  await db.transaction(async (tx) => {
    for (const name of ["A", "B"]) {
      await tx
        .insert(customers)
        .values({ fixture, name })
        .onConflictDoNothing();
      const [{ id: customerId }] = await tx
        .select()
        .from(customers)
        .where(and(eq(customers.fixture, fixture), eq(customers.name, name)));
      for (const [
        reference,
        product,
        totalCents,
        fulfillment,
        verifiedReturn,
      ] of fixtures) {
        if ((reference === 1048) !== (name === "B")) continue;
        const unpaid = reference === 1046;
        const [order] = await tx
          .insert(orders)
          .values({
            customerId,
            reference,
            product,
            totalCents,
            fulfillment,
            verifiedReturn,
            payment: unpaid ? "unpaid" : "paid",
            paidCents: unpaid ? 0 : totalCents,
          })
          .onConflictDoNothing()
          .returning();
        // Only initialize historical records alongside a newly inserted order.
        if (reference !== 1045 || !order) continue;
        const message = "Please refund my returned USB hub.";
        const outcome = {
          action: "refund",
          amount: totalCents,
          orderId: order.id,
        };
        const [request] = await tx
          .insert(requests)
          .values({
            customerId,
            message,
            selectedOrderId: order.id,
            key: "fixture-1045",
            fingerprint: createHash("sha256").update(message).digest("hex"),
            status: "executed",
            outcome,
          })
          .returning();
        const [refund] = await tx
          .insert(refunds)
          .values({
            customerId,
            orderId: order.id,
            requestId: request.id,
            amount: totalCents,
            source: "reviewer",
          })
          .returning();
        await tx
          .insert(audit)
          .values({
            actor: "reviewer",
            actorId: "historical-reviewer",
            requestId: request.id,
            event: "refund.executed",
            details: { ...outcome, refundId: refund.id, historical: true },
          });
      }
    }
  });
}
