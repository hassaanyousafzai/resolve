import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { Refused } from "@/services/actions";
import { customers } from "@/db/schema";
import type { DB } from "@/agent/lifecycle";
import {
  LimitExceeded,
  SubmissionConflict,
  Unavailable,
} from "@/services/errors";

let pool: DB | undefined;
export function database() {
  if (!process.env.DATABASE_URL) throw Error("Missing database configuration");
  return (pool ??= drizzle(
    postgres(process.env.DATABASE_URL, {
      ...(process.env.SUPABASE_CA_BASE64 && {
        ssl: {
          ca: Buffer.from(process.env.SUPABASE_CA_BASE64, "base64").toString("utf8"),
          rejectUnauthorized: true,
        },
      }),
      max: 6,
      prepare: false,
      idle_timeout: 20,
      connect_timeout: 5,
    }),
  ));
}
export const fixture = () => process.env.DEMO_FIXTURE || "demo";
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function reply(value: unknown, status = 200) {
  return NextResponse.json(value, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
const persona = z.enum([
  "customer-a",
  "customer-b",
  "reviewer-1",
  "reviewer-2",
]);
const claims = z.strictObject({
  persona,
  fixture: z.string(),
  expires: z.int(),
  nonce: z.uuid(),
});
const cookie = "resolve_session";
function origin() {
  const url = new URL(process.env.APP_ORIGIN!);
  if (
    url.protocol !== "https:" &&
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  )
    throw Error("HTTPS required");
  return url;
}
function signature(payload: string) {
  const key = process.env.SESSION_SECRET;
  if (!key || key.length < 32) throw Error("Missing session configuration");
  return createHmac("sha256", key)
    .update(origin().origin + "|" + payload)
    .digest("base64url");
}
export async function login(req: NextRequest) {
  const { persona: name } = z.strictObject({ persona }).parse(await body(req));
  const ttl = Number(process.env.SESSION_TTL_SECONDS ?? 3600);
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 86400)
    throw Error("Invalid session duration");
  const expires = Date.now() + ttl * 1000;
  const payload = Buffer.from(
    JSON.stringify({
      persona: name,
      fixture: fixture(),
      expires,
      nonce: randomUUID(),
    }),
  ).toString("base64url");
  const response = reply({ persona: name, expires });
  response.cookies.set(cookie, payload + "." + signature(payload), {
    httpOnly: true,
    secure: origin().protocol === "https:",
    sameSite: "strict",
    path: "/",
    maxAge: ttl,
  });
  return response;
}
export function session(req: NextRequest) {
  const parts = req.cookies.get(cookie)?.value.split(".");
  const invalid = new HttpError(401, "Session required");
  if (!parts || parts.length !== 2) throw invalid;
  const expected = Buffer.from(signature(parts[0])),
    actual = Buffer.from(parts[1]);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw invalid;
  const parsed = claims.safeParse(
    JSON.parse(Buffer.from(parts[0], "base64url").toString()),
  );
  if (
    !parsed.success ||
    parsed.data.expires <= Date.now() ||
    parsed.data.fixture !== fixture()
  )
    throw invalid;
  const expectedPersona = req.headers.get("x-resolve-persona");
  if (expectedPersona && expectedPersona !== parsed.data.persona)
    throw new HttpError(403, "Session changed. Reload the workspace.");
  return parsed.data;
}
export async function customer(req: NextRequest) {
  const { persona } = session(req);
  if (persona !== "customer-a" && persona !== "customer-b")
    throw new HttpError(403, "Customer required");
  const [row] = await database()
    .select({ id: customers.id })
    .from(customers)
    .where(
      and(
        eq(customers.fixture, fixture()),
        eq(customers.name, persona === "customer-a" ? "A" : "B"),
      ),
    );
  if (!row) throw new Unavailable();
  return row.id;
}
export function reviewer(req: NextRequest) {
  const { persona } = session(req);
  if (persona !== "reviewer-1" && persona !== "reviewer-2")
    throw new HttpError(403, "Reviewer required");
  return { role: "reviewer" as const, id: persona, fixture: fixture() };
}
export function endpoint<T = { params: Promise<Record<string, string>> }>(
  handler: (req: NextRequest, context: T) => Promise<Response>,
) {
  return async (req: NextRequest, context: T) => {
    try {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        req.headers.get("origin") !== origin().origin
      )
        throw new HttpError(403, "Invalid origin");
      return await handler(req, context);
    } catch (error) {
      if (error instanceof HttpError)
        return reply({ error: error.message }, error.status);
      if (error instanceof z.ZodError || error instanceof Refused)
        return reply({ error: "Invalid input" }, 400);
      if (error instanceof Unavailable)
        return reply({ error: "Unavailable" }, 404);
      if (error instanceof SubmissionConflict)
        return reply({ error: "Idempotency key already used" }, 409);
      if (error instanceof LimitExceeded)
        return reply({ error: "Request limit exceeded" }, 429);
      return reply({ error: "Internal server error" }, 500);
    }
  };
}
export async function body(req: NextRequest): Promise<unknown> {
  if (
    req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
      "application/json" ||
    !req.body
  )
    throw new HttpError(400, "JSON body required");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 16384) {
      await reader.cancel();
      throw new HttpError(413, "Body too large");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      (_, value: unknown) => {
        if (typeof value === "string" && /\u0000|[\uD800-\uDFFF]/u.test(value))
          throw Error("Invalid Unicode");
        return value;
      },
    );
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}
export type IdRoute = { params: Promise<{ id: string }> };
export async function routeId(context: IdRoute) {
  return z.uuid().parse((await context.params).id);
}
