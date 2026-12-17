import type { orders, requests } from "../db/schema";
export const AUTO_REFUND_LIMIT = 2500;
export const POLICY_VERSION = "usd-full-v2";
export type Facts = Pick<
  typeof orders.$inferSelect,
  | "id"
  | "reference"
  | "product"
  | "customerId"
  | "currency"
  | "totalCents"
  | "paidCents"
  | "payment"
  | "fulfillment"
  | "verifiedReturn"
  | "paymentFollowUp"
> & { refunded: boolean };
export type Authorization = Pick<
  typeof requests.$inferSelect,
  | "customerId"
  | "message"
  | "selectedOrderId"
  | "confirmedAction"
  | "confirmedAmount"
  | "confirmedAt"
>;
export type Action =
  { action: "refund"; amount: number } | { action: "cancel" };
export type Attempt = Action | { action: "manual" };
const deny = <T extends string>(reason: T) =>
  ({ decision: "DENY", reason, proposal: null }) as const;
const review = <T extends string>(reason: T, proposal: Action | null = null) =>
  ({ decision: "REQUIRE_APPROVAL", reason, proposal }) as const;

// Deliberately narrow grammar. Unrecognized wording cannot authorize execution.
function intent(
  message: string,
  order: Facts,
  action: Action["action"],
  selected: boolean,
) {
  const text = message.trim().toLowerCase();
  if (
    /\b(?:not|never|partial|only|instead|replace|replacement|or|except|without)\b/.test(
      text,
    )
  )
    return false;
  const match =
    /^(?:(?:my |the )?[a-z ]{1,48} (?:arrived|is|was) (?:damaged|broken)[.!] +)?(?:please )?(refund|cancel)(?: (?:my |the )?order(?: #?([0-9]{1,10}))?)?[.!]?$/.exec(
      text,
    );
  return (
    !!match &&
    match[1] === action &&
    (match[2] ? Number(match[2]) === order.reference : selected)
  );
}
export function evaluate(
  request: Authorization,
  order: Facts | null,
  attempt: Attempt,
) {
  if (attempt.action === "manual" && !order) return review("MANUAL");
  if (!order || order.customerId !== request.customerId)
    return deny("UNAVAILABLE");
  if (attempt.action === "manual") {
    // A confirmed, unambiguous repeat refund is already settled. A model
    // choosing manual escalation after reading eligibility cannot reopen it.
    if (
      order.refunded &&
      request.selectedOrderId === order.id &&
      request.confirmedAction === "refund" &&
      request.confirmedAt &&
      request.confirmedAmount === order.paidCents &&
      intent(request.message, order, "refund", true)
    )
      return deny("ALREADY_REFUNDED");
    return review("MANUAL");
  }
  if (attempt.action === "refund") {
    if (order.refunded) return deny("ALREADY_REFUNDED");
    if (order.payment !== "paid") return deny("UNPAID");
    if (order.fulfillment === "cancelled") return deny("CANCELLED");
    if (!Number.isSafeInteger(attempt.amount) || attempt.amount <= 0)
      return deny("INVALID_CENTS");
    if (attempt.amount > order.paidCents) return deny("OVERPAYMENT");
    if (attempt.amount !== order.paidCents) return review("PARTIAL");
  } else {
    if (order.fulfillment === "cancelled") return deny("CANCELLED");
    if (order.fulfillment !== "processing") return deny("FULFILLED");
    if (order.refunded) return review("REFUNDED_CANCELLATION");
  }
  if (order.currency !== "USD" || order.paymentFollowUp)
    return review("UNCERTAIN");
  if (request.selectedOrderId && request.selectedOrderId !== order.id)
    return review("ORDER_MISMATCH");
  if (
    request.confirmedAction &&
    (request.confirmedAction !== attempt.action ||
      request.confirmedAmount !==
        (attempt.action === "refund" ? attempt.amount : null))
  )
    return review("CONFIRMATION_MISMATCH");
  if (
    !intent(
      request.message,
      order,
      attempt.action,
      request.selectedOrderId === order.id,
    )
  )
    return review("UNCLEAR_INTENT");
  if (attempt.action === "refund") {
    if (/damaged|broken/i.test(request.message))
      return review("DAMAGE", attempt);
    if (order.paidCents > AUTO_REFUND_LIMIT)
      return review("ABOVE_LIMIT", attempt);
    if (!order.verifiedReturn) return review("UNVERIFIED_RETURN", attempt);
  } else if (order.payment === "paid")
    return review("PAYMENT_FOLLOW_UP", attempt);
  if (
    !request.confirmedAt ||
    !request.confirmedAction ||
    request.selectedOrderId !== order.id
  )
    return review("CONFIRMATION_REQUIRED", attempt);
  return { decision: "ALLOW", reason: "CONFIRMED", proposal: attempt } as const;
}
