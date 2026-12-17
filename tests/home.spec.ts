import { test, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { isolated } from "./isolation";
import { verifyEvidence } from "./evidence";
import { begin, reconcile } from "../src/agent/lifecycle";
import { trace } from "../src/agent/runner";
import { examples } from "../src/db/examples";
import { seed } from "../src/db/seed";
const fixture = process.env.BROWSER_FIXTURE!;
const sql = postgres(isolated(process.env.TEST_DATABASE_URL!), {
  onnotice: () => {},
});
const db = drizzle(sql);
const live = process.env.RESOLVE_LIVE === "1";
test.beforeAll(async () => {
  await migrate(db, { migrationsFolder: "drizzle" });
  await seed(db, fixture);
  await examples(db, fixture);
});
test.afterAll(async () => {
  try {
    await verifyEvidence(sql, fixture);
  } finally {
    await sql.end();
  }
});
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const row = (page: Page, n: number) =>
  page
    .locator(".row")
    .filter({ hasText: "#" + n })
    .first();
test("queue, evidence, timeline, filters and mobile navigation", async ({
  page,
}, info) => {
  await page.goto("/");
  await expect(button(page, "Approve $129.99 refund")).toBeVisible();
  await page.screenshot({ path: info.outputPath("queue.png"), fullPage: true });
  await page.getByText("Tool timeline").click();
  await expect(page.getByText(/1. get_order/)).toBeVisible();
  await page.getByLabel("Filter status").selectOption("denied");
  await expect(page.locator(".row")).toHaveCount(1);
  await expect(page.locator(".case")).toContainText("Already shipped");
  await page.getByLabel("Filter status").selectOption("invalidated");
  await expect(page.getByText("No matching requests")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Filter status").selectOption("");
  await row(page, 1047).click();
  await expect(page.locator(".decision")).toContainText("Payment follow-up");
  await expect(page.locator("body")).toHaveJSProperty("scrollWidth", 390);
  await page.screenshot({
    path: info.outputPath("mobile.png"),
    fullPage: true,
  });
  await button(page, "All requests").click();
  await expect(row(page, 1043)).toBeVisible();
});
for (const [reference, cents] of [
  [1043, 12999],
  [1050, 17999],
] as const)
  test(
    "two browser contexts converge on one reviewer for " + reference,
    async ({ page, browser }) => {
      if (reference === 1050) {
        const [owner] =
          await sql`select id from customers where name='A' and fixture=${fixture}`;
        const { ctx } = await begin(
          db,
          owner.id,
          { key: "race-1050", message: "Refund order 1050", reference },
          "demo-example",
          45000,
        );
        await trace(
          db,
          ctx,
          {
            toolCallId: "race",
            toolName: "request_refund",
            input: { reference, amount: cents },
          },
          1,
        );
        await reconcile(db, ctx, "finish");
      }
      const second = await browser.newContext();
      const other = await second.newPage();
      try {
        await Promise.all([page.goto("/"), other.goto("/")]);
        await other.getByLabel("Demo identity").selectOption("reviewer-2");
        await expect(other.getByLabel("Demo identity")).toHaveValue(
          "reviewer-2",
        );
        const screens = [page, other];
        const approve = "Approve $" + (cents / 100).toFixed(2) + " refund";
        for (const p of screens) {
          await row(p, reference).click();
          await expect(button(p, approve)).toBeVisible();
        }
        // Hold both outbound POSTs until both screens have committed to submitting.
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => (release = resolve));
        let count = 0;
        for (const p of screens)
          await p.route("**/decision", async (route) => {
            if (++count === 2) release();
            await barrier;
            await route.continue();
          });
        const responses = screens.map((p) =>
          p.waitForResponse((res) => res.url().endsWith("/decision"), {
            timeout: 15000,
          }),
        );
        await Promise.all(screens.map((p) => button(p, approve).click()));
        const results = await Promise.all(responses);
        expect(results.map((r) => r.status()).sort()).toEqual([200, 409]);
        const winner = await results.find((r) => r.status() === 200)!.json();
        expect(["reviewer-1", "reviewer-2"]).toContain(winner.reviewer);
        for (const p of screens) {
          await expect(p.locator(".resolution")).toContainText(
            "Approved by Reviewer " + winner.reviewer.at(-1),
          );
          await expect(button(p, approve)).toHaveCount(0);
          await expect(row(p, reference)).toContainText("Executed");
        }
        await expect(
          screens[results.findIndex((r) => r.status() === 409)]
            .locator("article")
            .getByRole("alert"),
        ).toContainText("conflict");
        expect(
          await sql`select f.amount_cents,e.reviewer,(select count(*)::int from audit_logs where request_id=e.request_id and event='refund.executed') events from refunds f join escalations e on e.request_id=f.request_id join customers c on c.id=f.customer_id where c.fixture=${fixture} and f.order_id=(select id from orders where customer_id=c.id and reference=${reference})`,
        ).toEqual([
          { amount_cents: cents, reviewer: winner.reviewer, events: 1 },
        ]);
      } finally {
        await second.close();
      }
    },
  );
test("rejection refreshes a passive reviewer and manual cases only support referral", async ({
  page,
  browser,
}) => {
  const other = await browser.newPage();
  try {
    await page.goto("/");
    await other.goto("/");
    await other.getByLabel("Demo identity").selectOption("reviewer-2");
    for (const p of [page, other]) {
      await row(p, 1042).click();
      await expect(button(p, "Approve $249.99 refund")).toBeVisible();
    }
    await button(page, "Reject").click();
    await expect(other.locator(".resolution")).toContainText(
      "Rejected by Reviewer 1",
      { timeout: 10000 },
    );
    await row(page, 1041).click();
    await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
    await expect(button(page, "Refer to support")).toBeDisabled();
    await page.getByLabel("Referral note").fill("Confirm replacement address");
    await button(page, "Refer to support").click();
    await expect(page.locator(".resolution")).toContainText(
      "Referred by Reviewer 1",
    );
  } finally {
    await other.close();
  }
});
test("simulator scopes orders and resets authorization after editing", async ({
  page,
}, info) => {
  await page.goto("/");
  await button(page, "New simulation").click();
  await page.getByText("Verified return", { exact: false }).first().click();
  await page.getByLabel("Action confirmation").selectOption("refund");
  await page.getByLabel("Customer message").fill("Replace my mat");
  await expect(page.getByLabel("Action confirmation")).toHaveValue("");
  await page.screenshot({
    path: info.outputPath("simulator.png"),
    fullPage: true,
  });
  await page.getByLabel("Demo identity").selectOption("customer-b");
  await expect(
    page.locator(".compose select").first().locator("option"),
  ).toHaveCount(2);
  await expect(page.locator(".compose")).toContainText("1048");
  await expect(page.locator(".compose")).not.toContainText("1041");
});
if (!live)
  test("provider failure yields manual review with no financial control", async ({
    page,
  }) => {
    await page.goto("/");
    await button(page, "Simulator").click();
    await page.getByText("Replacement", { exact: true }).click();
    await button(page, "Submit request").click();
    await expect(page.locator(".resolution")).toContainText(
      "Agent could not finish",
    );
    await button(page, "View as reviewer").click();
    await expect(button(page, "Refer to support")).toBeVisible();
    await expect(page.locator(".timeline")).toContainText("Provider error");
  });
if (live)
  for (const [preset, confirmation, expected] of [
    ["Verified return", "refund", "Executed"],
    ["High-value refund", "", "Pending review"],
    ["Shipped order", "", "Denied"],
  ]) {
    test("live Gemini simulator " + expected, async ({ page }) => {
      await page.goto("/");
      await button(page, "Simulator").click();
      await page.locator(".preset").filter({ hasText: preset }).click();
      if (confirmation)
        await page.getByLabel("Action confirmation").selectOption(confirmation);
      await button(page, "Submit request").click();
      await expect(page.locator(".resolution .badge")).toBeVisible({
        timeout: 55000,
      });
      await expect(page.locator(".resolution .badge")).toHaveText(expected, {
        timeout: 5000,
      });
      await button(page, "View as reviewer").click();
      await expect(page.locator(".timeline > p").first()).toContainText(
        "Completed",
      );
      if (expected === "Pending review")
        await expect(button(page, "Approve $249.99 refund")).toBeVisible();
      if (expected === "Executed")
        expect(
          await sql`select amount_cents from refunds f join orders o on f.order_id=o.id join customers c on c.id=o.customer_id where c.fixture=${fixture} and o.reference=1041`,
        ).toEqual([{ amount_cents: 1999 }]);
    });
  }

if (!live)
  test("a lost submission response reuses the same key and keeps one request", async ({
    page,
  }) => {
    await page.goto("/");
    await button(page, "Simulator").click();
    await page
      .locator(".preset")
      .filter({ hasText: "Verified return" })
      .click();
    const keys: string[] = [];
    await page.route("**/api/requests", async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length === 1) {
        await route.fetch();
        await route.abort("failed");
      } else await route.continue();
    });
    await button(page, "Submit request").click();
    await button(page, "Retry submission").click();
    await expect(page.locator(".resolution")).toContainText(
      "Agent could not finish",
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(
      await sql`select count(*)::int n from support_requests r join customers c on c.id=r.customer_id join agent_runs g on g.request_id=r.id where c.fixture=${fixture} and r.idempotency_key=${keys[0]}`,
    ).toEqual([{ n: 1 }]);
  });

if (!live)
  test("customer sees referral while the original result remains open", async ({
    page,
    browser,
  }) => {
    await page.goto("/");
    await button(page, "Simulator").click();
    await page.locator(".preset").filter({ hasText: "Replacement" }).click();
    const message = "Please replace my scratched mat " + crypto.randomUUID();
    await page.getByLabel("Customer message").fill(message);
    await button(page, "Submit request").click();
    await expect(page.locator(".resolution .badge")).toHaveText(
      /pending review/i,
    );
    const reviewer = await browser.newPage();
    try {
      await reviewer.goto(page.url());
      await reviewer
        .locator(".row")
        .filter({ hasText: message })
        .click({ timeout: 5000 });
      await reviewer
        .locator("textarea")
        .fill("Replacement team will follow up");
      await button(reviewer, "Refer to support").click();
      await expect(reviewer.locator(".case")).toContainText(/referred/i);
      await expect(page.locator(".resolution .badge")).toHaveText(/referred/i, {
        timeout: 7500,
      });
    } finally {
      await reviewer.close();
    }
  });
