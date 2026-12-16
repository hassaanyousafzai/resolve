import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, it, expect } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { seed } from "../src/db/seed";

import { isolated } from "./isolation";
const sql = postgres(isolated(process.env.TEST_DATABASE_URL!), {
  max: 1,
  onnotice: () => {},
});
const db = drizzle(sql);
const fixture = randomUUID();
const rows = (tag: string) =>
  sql`select o.*,c.name from orders o join customers c on c.id=o.customer_id where c.fixture=${tag} order by reference`;
beforeAll(async () => {
  const [identity] = await sql`select current_database() as name`;
  expect(identity.name).toBe("resolve_test");
  await migrate(db, { migrationsFolder: "drizzle" });
  await seed(db, fixture);
});
afterAll(async () => {
  await sql.end();
});
it("refuses application and remote databases", () => {
  expect(() => isolated(process.env.DATABASE_URL!)).toThrow();
  expect(() => isolated("postgres://example.org/resolve_test")).toThrow();
});
it("seeds each expected order and historical refund once", async () => {
  const original = await rows(fixture);
  await seed(db, fixture);
  expect(await rows(fixture)).toEqual(original);
  expect(
    original.map((o) => [
      o.reference,
      o.total_cents,
      o.paid_cents,
      o.fulfillment,
      o.verified_return,
      o.name,
    ]),
  ).toEqual([
    [1041, 1999, 1999, "delivered", true, "A"],
    [1042, 24999, 24999, "delivered", false, "A"],
    [1043, 12999, 12999, "delivered", false, "A"],
    [1044, 8999, 8999, "shipped", false, "A"],
    [1045, 5999, 5999, "delivered", true, "A"],
    [1046, 3999, 0, "processing", false, "A"],
    [1047, 49999, 49999, "processing", false, "A"],
    [1048, 9999, 9999, "delivered", false, "B"],
    [1049, 1599, 1599, "delivered", true, "A"],
    [1050, 17999, 17999, "delivered", false, "A"],
  ]);
  expect(
    await sql`select r.amount_cents,a.event from refunds r join support_requests s on r.request_id=s.id join audit_logs a on a.request_id=s.id where r.order_id=${original[4].id} and s.status='executed'`,
  ).toEqual([{ amount_cents: 5999, event: "refund.executed" }]);
});
it("enforces ownership, money and uniqueness", async () => {
  const orders = await rows(fixture);
  const [r] = await sql`select * from refunds where order_id=${orders[4].id}`;
  await expect(
    sql`insert into refunds(order_id,request_id,customer_id,amount_cents,source) values(${r.order_id},${r.request_id},${r.customer_id},5999,'reviewer')`,
  ).rejects.toMatchObject({ code: "23505" });
  await expect(
    sql`update refunds set amount_cents=0 where id=${r.id}`,
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`update support_requests set selected_order_id=${orders[7].id} where id=${r.request_id}`,
  ).rejects.toMatchObject({ code: "23503" });
});
it("preserves reviewer decisions and changed orders while isolating fresh demos", async () => {
  const orders = await rows(fixture);
  const o = orders[5];
  await sql`update orders set fulfillment='cancelled',cancelled_at=now() where id=${o.id}`;
  const [request] =
    await sql`insert into support_requests(customer_id,message,idempotency_key,fingerprint,status) values(${o.customer_id},'Refund','test','test','rejected') returning id`;
  const [run] =
    await sql`insert into agent_runs(request_id,model,provider,deadline_at,status,ended_at) values(${request.id},'fixture','fixture',now(),'completed',now()) returning id`;
  const [proposal] =
    await sql`insert into escalations(request_id,run_id,customer_id,order_id,action,amount_cents,evidence,policy_version,reason,status,reviewer,decided_at) values(${request.id},${run.id},${o.customer_id},${orders[2].id},'refund',12999,'{}','1','damage','rejected','R1',now()) returning *`;
  await expect(
    sql`update escalations set status='approved' where id=${proposal.id}`,
  ).rejects.toMatchObject({ code: "P0001" });
  await seed(db, fixture);
  expect(await sql`select * from escalations where id=${proposal.id}`).toEqual([
    proposal,
  ]);
  expect((await rows(fixture))[5].fulfillment).toBe("cancelled");
  const fresh = randomUUID();
  await seed(db, fresh);
  expect((await rows(fresh))[5].fulfillment).toBe("processing");
});
