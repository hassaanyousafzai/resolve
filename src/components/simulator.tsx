import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowUpRight,
  Box,
  FlaskConical,
  Send,
  UserRound,
} from "lucide-react";
import {
  api,
  labels,
  money,
  reason,
  human,
  type Order,
  type Persona,
  type Result,
} from "./client";
import { Badge, Retry } from "./review";

const scenarios = [
  [
    1043,
    "Damaged keyboard",
    "My keyboard arrived damaged. Please refund order 1043.",
  ],
  [1041, "Verified return", "Refund order 1041"],
  [1046, "Unpaid cancellation", "Cancel order 1046"],
  [1047, "Paid cancellation", "Cancel order 1047"],
  [1044, "Shipped order", "Cancel order 1044"],
  [1042, "High-value refund", "Refund order 1042"],
  [1045, "Repeat refund", "Refund order 1045"],
  [1049, "Refund race", "Refund order 1049"],
  [1050, "Approval race", "Refund order 1050"],
  [1048, "Headphone refund", "Refund order 1048"],
  [0, "Replacement", "Can you replace my damaged item?"],
] as const;
export function Simulator({
  person,
  busy,
  setBusy,
  inspect,
}: {
  person: Persona;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  inspect: (id: string) => void;
}) {
  const orders = useQuery({
    queryKey: ["orders", person],
    queryFn: () => api<{ orders: Order[] }>("orders", person),
  });
  const [reference, choose] = useState(0),
    [message, write] = useState(""),
    [authorization, setAuthorization] = useState({ action: "", amount: 0 });
  function authorize(action: string) {
    setAuthorization({ action, amount: order?.paidCents ?? 0 });
  }
  const last = useRef<{ key: string; body: string } | null>(null);
  const list = orders.data?.orders ?? [];
  const order = list.find((o) => o.reference === reference);
  // A refresh must never silently increase the amount the customer selected.
  const confirm =
    authorization.action === "refund" &&
    authorization.amount !== order?.paidCents
      ? ""
      : authorization.action;
  const submit = useMutation({
    mutationFn: async () => {
      const body = {
        message: message.trim(),
        reference: reference || undefined,
        confirmation:
          confirm && order
            ? {
                action: confirm,
                amount: confirm === "refund" ? authorization.amount : undefined,
              }
            : undefined,
      };
      const json = JSON.stringify(body);
      if (!last.current || last.current.body !== json)
        last.current = { key: crypto.randomUUID(), body: json };
      return api<Result>("requests", person, body, last.current.key);
    },
    onMutate: () => setBusy(true),
    onSettled: () => {
      setBusy(false);
      void orders.refetch();
    },
  });
  const id = submit.data?.requestId;
  const unsettled = (status?: string) =>
    status === "processing" || status === "pending_review";
  const progress = useQuery({
    queryKey: ["outcome", person, id],
    enabled: !!id && unsettled(submit.data?.status),
    queryFn: () => api<Result>("me/requests/" + id, person),
    refetchInterval: (q) =>
      unsettled(q.state.data?.status ?? submit.data?.status) ? 2500 : false,
  });
  const result = progress.data ?? submit.data;
  const finalStatus = progress.data?.status;
  const refreshOrders = orders.refetch;
  useEffect(() => {
    if (finalStatus === "executed") void refreshOrders();
  }, [finalStatus, refreshOrders]);
  function reset() {
    last.current = null;
    submit.reset();
    authorize("");
    write("");
    choose(0);
  }
  if (orders.isError)
    return <Retry error={orders.error} retry={() => orders.refetch()} />;
  return (
    <>
      <div className="heading">
        <h1>Customer simulator</h1>
      </div>
      <div className="split simulator">
        <aside className="card">
          <h2>
            <FlaskConical />
            Scenario presets
          </h2>
          <p>Choose a starting message or write your own.</p>
          {scenarios
            .filter(([n]) => !n || list.some((o) => o.reference === n))
            .map(([n, label, text]) => (
              <button
                disabled={busy}
                key={n}
                className="preset"
                aria-pressed={message === text && n === reference}
                onClick={() => {
                  reset();
                  choose(n);
                  write(text);
                }}
              >
                {label}
                <small>{n ? "#" + n : ""}</small>
              </button>
            ))}
        </aside>
        <form
          className="card compose"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && !result) submit.mutate();
          }}
        >
          <h2>
            <UserRound />
            {labels[person]}
          </h2>
          <p>
            Use fictional details only. Submitting sends this complaint to
            Gemini.
          </p>
          <fieldset disabled={busy || !!result || orders.isLoading}>
            <label>
              Order
              <select
                value={reference}
                onChange={(e) => {
                  choose(Number(e.target.value));
                  authorize("");
                }}
              >
                <option value={0}>No order selected</option>
                {list.map((o) => (
                  <option value={o.reference} key={o.reference}>
                    #{o.reference} · {o.product} · {money(o.totalCents)}
                  </option>
                ))}
              </select>
            </label>
            {order && (
              <div className="meta">
                <Box />
                {human(order.fulfillment)} ·{" "}
                {order.refunded ? "Refunded" : human(order.payment)} ·{" "}
                {order.verifiedReturn
                  ? "Return verified"
                  : "No verified return"}
              </div>
            )}
            <label>
              Customer message
              <textarea
                required
                maxLength={4000}
                rows={5}
                value={message}
                placeholder="What happened, and what would you like us to do?"
                onChange={(e) => {
                  write(e.target.value);
                  authorize("");
                }}
              />
            </label>
            <label>
              Action confirmation
              <select
                value={confirm}
                disabled={!order}
                onChange={(e) => authorize(e.target.value)}
              >
                <option value="">No automatic action authorized</option>
                {order && (
                  <>
                    {!!order.paidCents && (
                      <option value="refund">
                        Authorize full {money(order.paidCents)} refund for #
                        {reference}
                      </option>
                    )}
                    <option value="cancel">
                      Authorize cancellation of #{reference}
                    </option>
                  </>
                )}
              </select>
            </label>
            <p>
              Confirmation allows an eligible action to execute immediately.
              Store policy still applies.
            </p>
            <button
              className="primary"
              disabled={!message.trim() || busy || !!result}
            >
              <Send />
              {busy
                ? "Investigating…"
                : submit.isError
                  ? "Retry submission"
                  : "Submit request"}
            </button>
          </fieldset>
          {submit.error && (
            <p role="alert">
              {submit.error.message} Retry the same submission to check for a
              recorded outcome.
            </p>
          )}
          {progress.error && (
            <Retry error={progress.error} retry={() => progress.refetch()} />
          )}
          {result && (
            <section className="resolution" role="status">
              <Badge status={result.status} />
              <p>
                {result.status === "executed"
                  ? result.action === "refund"
                    ? money(result.amount!) + " refund recorded."
                    : "Order cancelled."
                  : result.status === "processing"
                    ? "Waiting for the agent…"
                    : reason(result.reason)}
              </p>
              <div className="actions">
                <button type="button" className="outline" onClick={reset}>
                  New request <ArrowRight />
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => inspect(result.requestId)}
                >
                  View as reviewer <ArrowUpRight />
                </button>
              </div>
            </section>
          )}
        </form>
      </div>
    </>
  );
}
