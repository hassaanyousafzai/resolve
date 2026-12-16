import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { seed } from "./seed";
import { randomUUID } from "node:crypto";
async function main() {
  const command = process.argv[2];
  const url =
    command === "migrate"
      ? process.env.MIGRATION_DATABASE_URL
      : process.env.DATABASE_URL;
  if (!url) throw Error("Missing database URL");
  const client = postgres(url, { max: 1, prepare: false });
  try {
    const db = drizzle(client);
    if (command === "migrate")
      await migrate(db, { migrationsFolder: "drizzle" });
    else if (command === "seed") {
      const fixture = process.argv.includes("--fresh") ? randomUUID() : "demo";
      await seed(db, fixture);
      console.log("Seeded fixture", fixture);
    } else if (command === "examples") {
      const { examples } = await import("./examples");
      await examples(db, process.env.DEMO_FIXTURE || "demo");
    } else if (command === "inspect") {
      const fixture = process.argv[3] ?? "demo";
      console.table(
        await client`
        SELECT c.name AS customer, o.reference, o.product, o.total_cents,
          o.paid_cents, o.fulfillment, o.verified_return, r.amount_cents AS refunded
        FROM orders o JOIN customers c ON c.id = o.customer_id
        LEFT JOIN refunds r ON r.order_id = o.id
        WHERE c.fixture = ${fixture} ORDER BY o.reference
      `,
      );
    } else throw Error("Unknown database command");
  } finally {
    await client.end();
  }
}
void main();
