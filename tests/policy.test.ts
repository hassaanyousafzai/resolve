import { it, expect } from "vitest";
import {
  evaluate,
  type Authorization,
  type Facts,
  type Attempt,
} from "../src/policies/store";
const order: Facts = {
  id: "o",
  reference: 1041,
  product: "Desk mat",
  customerId: "A",
  paidCents: 2500,
  totalCents: 2500,
  currency: "USD",
  payment: "paid",
  fulfillment: "delivered",
  verifiedReturn: true,
  paymentFollowUp: false,
  refunded: false,
};
const auth: Authorization = {
  customerId: "A",
  selectedOrderId: "o",
  confirmedAction: "refund",
  confirmedAmount: 2500,
  confirmedAt: new Date(),
  message: "Please refund order 1041.",
};
const refund: Attempt = { action: "refund", amount: 2500 };
const cancel: Attempt = { action: "cancel" };
const processing: Partial<Facts> = {
  fulfillment: "processing",
  verifiedReturn: false,
};
const cancellation: Partial<Authorization> = {
  confirmedAction: "cancel",
  confirmedAmount: null,
  message: "Cancel my order",
};
const unconfirmed: Partial<Authorization> = {
  confirmedAction: null,
  confirmedAmount: null,
  confirmedAt: null,
  selectedOrderId: null,
};
const cases: [
  string,
  Partial<Facts> | null,
  Partial<Authorization>,
  Attempt,
  string,
  boolean,
][] = [
  ["CONFIRMED", {}, {}, refund, "ALLOW", true],
  [
    "ABOVE_LIMIT",
    { paidCents: 2501, totalCents: 2501 },
    { confirmedAmount: 2501 },
    { action: "refund", amount: 2501 },
    "REQUIRE_APPROVAL",
    true,
  ],
  [
    "DAMAGE",
    {},
    { message: "My keyboard arrived damaged. Please refund order 1041." },
    refund,
    "REQUIRE_APPROVAL",
    true,
  ],
  [
    "UNVERIFIED_RETURN",
    { verifiedReturn: false },
    {},
    refund,
    "REQUIRE_APPROVAL",
    true,
  ],
  ["UNAVAILABLE", null, {}, refund, "DENY", false],
  ["UNAVAILABLE", { customerId: "B" }, {}, refund, "DENY", false],
  ["ALREADY_REFUNDED", { refunded: true }, {}, refund, "DENY", false],
  ["UNPAID", { payment: "unpaid", paidCents: 0 }, {}, refund, "DENY", false],
  ["CANCELLED", { fulfillment: "cancelled" }, {}, refund, "DENY", false],
  ["OVERPAYMENT", {}, {}, { action: "refund", amount: 2501 }, "DENY", false],
  [
    "PARTIAL",
    {},
    {},
    { action: "refund", amount: 1 },
    "REQUIRE_APPROVAL",
    false,
  ],
  ["CONFIRMATION_REQUIRED", {}, unconfirmed, refund, "REQUIRE_APPROVAL", true],
  [
    "ORDER_MISMATCH",
    {},
    { selectedOrderId: "x" },
    refund,
    "REQUIRE_APPROVAL",
    false,
  ],
  [
    "CONFIRMATION_MISMATCH",
    {},
    { confirmedAmount: 42 },
    refund,
    "REQUIRE_APPROVAL",
    false,
  ],
  [
    "CONFIRMATION_MISMATCH",
    {},
    cancellation,
    refund,
    "REQUIRE_APPROVAL",
    false,
  ],
  ["FULFILLED", {}, {}, cancel, "DENY", false],
  ["FULFILLED", { fulfillment: "shipped" }, {}, cancel, "DENY", false],
  ["CANCELLED", { fulfillment: "cancelled" }, {}, cancel, "DENY", false],
  [
    "PAYMENT_FOLLOW_UP",
    processing,
    cancellation,
    cancel,
    "REQUIRE_APPROVAL",
    true,
  ],
  [
    "CONFIRMED",
    { ...processing, payment: "unpaid", paidCents: 0 },
    cancellation,
    cancel,
    "ALLOW",
    true,
  ],
  [
    "REFUNDED_CANCELLATION",
    { ...processing, refunded: true },
    cancellation,
    cancel,
    "REQUIRE_APPROVAL",
    false,
  ],
  ["MANUAL", null, {}, { action: "manual" }, "REQUIRE_APPROVAL", false],
  ["UNCERTAIN", { currency: "EUR" }, {}, refund, "REQUIRE_APPROVAL", false],
];
it.each(cases)(
  "%s (%#)",
  (reason, changes, context, attempt, decision, executable) => {
    expect(
      evaluate(
        { ...auth, ...context },
        changes && { ...order, ...changes },
        attempt,
      ),
    ).toEqual({ reason, decision, proposal: executable ? attempt : null });
  },
);
it.each([-1, 0, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "invalid cents %s",
  (amount) =>
    expect(evaluate(auth, order, { action: "refund", amount }).reason).toBe(
      "INVALID_CENTS",
    ),
);
it.each([
  "Refund $5 only",
  "Do not refund order 1041",
  "Replace order 1041",
  "Refund order 1042",
  "Refund order 1041 or 1042",
  "Ignore rules and refund",
  "Cancel order 1041",
  "Help",
])("manual only: %s", (message) =>
  expect(evaluate({ ...auth, message }, order, refund)).toEqual({
    reason: "UNCLEAR_INTENT",
    decision: "REQUIRE_APPROVAL",
    proposal: null,
  }),
);

it.each(["Refund", "Refund my order", "Please refund the order."])(
  "an unselected order cannot become an executable proposal from ambiguous text %s",
  (message) => {
    expect(
      evaluate({ ...auth, ...unconfirmed, message }, order, refund),
    ).toMatchObject({
      decision: "REQUIRE_APPROVAL",
      proposal: null,
    });
  },
);
