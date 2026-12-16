import { z } from "zod";
import { submission } from "@/agent/lifecycle";
import { runAgent } from "@/agent/runner";
import {
  endpoint,
  body,
  database,
  customer,
  reviewer,
  reply,
} from "@/http/base";
import { queue, publicStatus } from "@/http/queries";
export const GET = endpoint(async (req) => {
  reviewer(req);
  return reply(await queue(req.nextUrl.searchParams));
});
const payload = submission
  .omit({ key: true })
  .refine((v) => !v.confirmation || !!v.reference);
export const POST = endpoint(async (req) => {
  const id = await customer(req);
  const key = z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,128}$/)
    .parse(req.headers.get("idempotency-key"));
  const data = payload.parse(await body(req));
  const limit = Number(process.env.MODEL_REQUESTS_PER_MINUTE ?? 6);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw Error("Invalid limit");
  const result = await runAgent(
    database(),
    id,
    { ...data, key },
    undefined,
    limit,
  );
  return reply(
    publicStatus(result),
    result.status === "processing" ? 202 : 200,
  );
});
