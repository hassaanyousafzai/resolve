import { AUTO_REFUND_LIMIT } from "@/policies/store";
import type { detail, queue, ownedOrders, publicStatus } from "@/http/queries";
export type Order = Awaited<ReturnType<typeof ownedOrders>>[number];
type Json<T> = T extends Date
  ? string
  : T extends object
    ? { [K in keyof T]: Json<T[K]> }
    : T;
export type Case = Json<Awaited<ReturnType<typeof detail>>>;
export type Queue = Json<Awaited<ReturnType<typeof queue>>>;
export type Result = ReturnType<typeof publicStatus>;
export const labels = {
  "reviewer-1": "Reviewer 1",
  "reviewer-2": "Reviewer 2",
  "customer-a": "Customer A",
  "customer-b": "Customer B",
};
export type Persona = keyof typeof labels;
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function api<T>(
  path: string,
  persona?: Persona,
  data?: object,
  key?: string,
): Promise<T> {
  const res = await fetch("/api/" + path, {
    cache: "no-store",
    method: data ? "POST" : "GET",
    headers: {
      ...(persona ? { "X-Resolve-Persona": persona } : {}),
      ...(data ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(data),
  });
  const value = await res.json();
  if (!res.ok)
    throw new ApiError(
      res.status,
      res.status === 429
        ? "Request limit reached. Try again in a minute."
        : value.error || "Another reviewer has already decided this case.",
    );
  return value;
}
export const money = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    n / 100,
  );
export const human = (s: string) =>
  s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replaceAll("_", " ");
export const reasons: Record<string, string> = {
  DAMAGE: "Damage reported",
  ABOVE_LIMIT: "Above " + money(AUTO_REFUND_LIMIT) + " limit",
  PAYMENT_FOLLOW_UP: "Payment follow-up required",
  MANUAL: "Manual follow-up",
  FULFILLED: "Already shipped or delivered",
  AGENT_FAILURE: "Agent could not finish",
  CONFIRMATION_REQUIRED: "Confirmation required",
  CONFIRMED: "Customer confirmed",
  ALREADY_REFUNDED: "Already refunded",
  UNAVAILABLE: "Order unavailable",
  PARTIAL: "Partial refund requested",
  UNCLEAR_INTENT: "Clarification needed",
  UNVERIFIED_RETURN: "Return not verified",
  FACTS_CHANGED: "Order facts changed",
  REVIEWER_REJECTED: "Reviewer rejected the proposal",
};
export const reason = (s?: string | null) =>
  s ? (reasons[s] ?? human(s)) : "Historical record";
export function age(date: string) {
  const minutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(date)) / 60000),
  );
  return minutes < 1
    ? "Just now"
    : minutes < 60
      ? minutes + "m ago"
      : minutes < 1440
        ? Math.floor(minutes / 60) + "h ago"
        : Math.floor(minutes / 1440) + "d ago";
}
