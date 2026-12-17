import { AUTO_REFUND_LIMIT, POLICY_VERSION } from "@/policies/store";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Ban,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Clock3,
  FlaskConical,
  History,
  Inbox,
  ListFilter,
  MessageSquareText,
  Package,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  UserRound,
  Workflow,
  X,
} from "lucide-react";
import {
  age,
  api,
  ApiError,
  human,
  labels,
  money,
  reason,
  type Persona,
  type Queue,
  type Case,
} from "./client";

const poll = 3000;
const statuses = [
  "pending_review",
  "processing",
  "executed",
  "denied",
  "rejected",
  "referred",
  "invalidated",
  "received",
];
export function Badge({ status }: { status: string }) {
  return (
    <span className={"badge " + status}>
      <i />
      {human(status)}
    </span>
  );
}
function kind(action: string | null) {
  return action === "cancel"
    ? "Cancellation"
    : action === "refund"
      ? "Refund"
      : "Manual follow-up";
}
type Props = {
  person: Persona;
  target?: string;
  simulate: () => void;
  setBusy: (busy: boolean) => void;
};
export function Review({ person, target, simulate, setBusy }: Props) {
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(1);
  const [selected, select] = useState(target);
  const [mobile, setMobile] = useState(!!target);
  const cache = useQueryClient();
  const queue = useQuery({
    queryKey: ["queue", person, filter, page],
    queryFn: () =>
      api<Queue>(
        "requests?page=" + page + (filter ? "&status=" + filter : ""),
        person,
      ),
    refetchInterval: poll,
  });
  const items = queue.data?.items ?? [];
  // Pin the first visible request. Reordering during polling must not swap the action under a reviewer.
  const id = selected ?? items[0]?.id;
  if (!selected && id) select(id);
  const detail = useQuery({
    queryKey: ["detail", person, id],
    queryFn: () => api<Case>("requests/" + id, person),
    enabled: !!id,
    refetchInterval: poll,
  });
  function reset(n: number) {
    setPage(n);
    select(undefined);
    setMobile(false);
  }
  return (
    <>
      <div className="heading">
        <h1>Review queue</h1>
        <div className="tools">
          <span
            className="live"
            title={
              queue.dataUpdatedAt
                ? "Last refreshed " +
                  new Date(queue.dataUpdatedAt).toLocaleTimeString()
                : "Connecting"
            }
          >
            <i />
            {queue.isError || detail.isError ? "Sync issue" : "Auto-refresh"}
          </span>
          <button
            className="outline square"
            aria-label="Refresh queue"
            onClick={() => cache.invalidateQueries()}
          >
            <RefreshCw />
          </button>
          <button className="primary" onClick={simulate}>
            <FlaskConical />
            New simulation
          </button>
        </div>
      </div>
      <div className={"split " + (mobile ? "mobile-detail" : "")}>
        <aside className="card list">
          <div className="listhead">
            <h2>Requests</h2>
            <label className="filter">
              <ListFilter />
              {filter ? human(filter) : "All statuses"}
              <ChevronDown />
              <select
                aria-label="Filter status"
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  reset(1);
                }}
              >
                <option value="">All statuses</option>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {human(s)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="scroll">
            {queue.isLoading ? (
              <p className="empty">Loading requests…</p>
            ) : queue.isError ? (
              <Retry error={queue.error} retry={() => queue.refetch()} />
            ) : !items.length ? (
              <p className="empty">No matching requests</p>
            ) : (
              items.map((row) => {
                const Icon =
                  row.action === "cancel"
                    ? Ban
                    : row.action === "refund"
                      ? RotateCcw
                      : UserRound;
                return (
                  <button
                    key={row.id}
                    className="row"
                    aria-pressed={id === row.id}
                    onClick={() => {
                      select(row.id);
                      setMobile(true);
                    }}
                  >
                    <div className="between">
                      <strong>
                        <span className={"icon " + row.action}>
                          <Icon />
                        </span>
                        {row.reference ? "#" + row.reference : "No order"}{" "}
                        <span className="name">Customer {row.customer}</span>
                      </strong>
                      <time>{age(row.createdAt)}</time>
                    </div>
                    <p>{row.excerpt}</p>
                    <div className="between">
                      <Badge status={row.status} />
                      <span className="amount">
                        {row.action
                          ? kind(row.action)
                          : row.status === "pending_review"
                            ? "Manual"
                            : "—"}{" "}
                        {row.amount ? money(row.amount) : ""}
                      </span>
                    </div>
                    <small>{reason(row.reason)}</small>
                  </button>
                );
              })
            )}
          </div>
          {(page > 1 || queue.data?.hasMore) && (
            <div className="pager">
              <button
                aria-label="Previous page"
                disabled={page === 1}
                onClick={() => reset(page - 1)}
              >
                <ArrowLeft />
              </button>
              Page {page}
              <button
                aria-label="Next page"
                disabled={!queue.data?.hasMore}
                onClick={() => reset(page + 1)}
              >
                <ArrowRight />
              </button>
            </div>
          )}
        </aside>
        <div className="pane">
          <button className="back" onClick={() => setMobile(false)}>
            <ArrowLeft /> All requests
          </button>
          {!id ? (
            <div className="card empty">
              <Inbox />
              {queue.isLoading
                ? "Loading…"
                : "Select a request or start a new simulation."}
            </div>
          ) : detail.isError ? (
            <Retry error={detail.error} retry={() => detail.refetch()} />
          ) : !detail.data ? (
            <div className="card empty">Loading case…</div>
          ) : (
            <CasePanel
              key={id}
              item={detail.data}
              person={person}
              pin={() => select(id)}
              setBusy={setBusy}
              expand={target === id}
            />
          )}
        </div>
      </div>
    </>
  );
}
export function Retry({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div className="card empty" role="alert">
      {error.message}
      <button
        className="outline"
        onClick={() =>
          error instanceof ApiError && [401, 403].includes(error.status)
            ? location.reload()
            : retry()
        }
      >
        Try again
      </button>
    </div>
  );
}
function CasePanel({
  item: r,
  person,
  pin,
  setBusy,
  expand,
}: {
  item: Case;
  person: Persona;
  pin: () => void;
  setBusy: Props["setBusy"];
  expand: boolean;
}) {
  const o = r.order,
    p = r.proposal;
  const [note, setNote] = useState("");
  const cache = useQueryClient();
  const mutation = useMutation({
    mutationFn: (decision: string) =>
      api("escalations/" + p!.id + "/decision", person, {
        decision,
        note: note.trim() || undefined,
      }),
    onMutate: () => {
      pin();
      setBusy(true);
    },
    onSettled: async () => {
      await Promise.all(
        ["queue", "detail"].map((key) =>
          cache.invalidateQueries({ queryKey: [key] }),
        ),
      );
      setBusy(false);
    },
  });
  const pending = r.status === "pending_review" && p?.status === "pending";
  const manual = !p?.action;
  const cancel = p?.action === "cancel";
  const paid = cancel && o?.payment === "paid";
  const action = cancel ? "cancellation" : money(p?.amount ?? 0) + " refund";
  const saved = (p?.evidence as { order?: Record<string, unknown> } | null)
    ?.order;
  const changed =
    !manual &&
    (!saved ||
      !o ||
      p?.policyVersion !== POLICY_VERSION ||
      saved.product !== o.product ||
      Object.entries(o).some(([k, v]) => k in saved && saved[k] !== v));
  const conflict =
    mutation.error instanceof ApiError && mutation.error.status === 409;
  const policy = p?.reason ?? r.reason;
  const checks: [boolean, string][] = [];
  if (o) {
    checks.push([true, "Order belongs to customer"]);
    if (r.action === "refund") {
      checks.push([
        o.payment === "paid" && !o.refunded,
        o.refunded
          ? "Already refunded"
          : o.payment === "paid"
            ? "Payment captured"
            : "Order unpaid",
      ]);
      checks.push([
        o.paidCents <= AUTO_REFUND_LIMIT,
        o.paidCents > AUTO_REFUND_LIMIT
          ? "Above " + money(AUTO_REFUND_LIMIT) + " auto-refund limit"
          : "Within " + money(AUTO_REFUND_LIMIT) + " auto-refund limit",
      ]);
      checks.push([
        o.verifiedReturn,
        o.verifiedReturn ? "Return verified" : "Return not verified",
      ]);
    } else if (r.action === "cancel" || policy === "FULFILLED") {
      checks.push([
        o.fulfillment === "processing",
        o.fulfillment === "processing"
          ? "Order is unshipped"
          : "Order already shipped",
      ]);
    }
  }
  if (
    policy &&
    ![
      "ABOVE_LIMIT",
      "FULFILLED",
      "UNVERIFIED_RETURN",
      "ALREADY_REFUNDED",
    ].includes(policy)
  )
    checks.push([policy === "CONFIRMED", reason(policy)]);
  return (
    <article className="card case">
      <div className="casehead">
        <div>
          <div className="title">
            <h2>
              {r.action
                ? kind(r.action) + " request"
                : r.status === "pending_review"
                  ? "Manual follow-up"
                  : "Support request"}
            </h2>
            <Badge status={r.status} />
          </div>
          <div className="meta">
            <UserRound /> Customer {r.customer}
            <span>·</span>
            {r.reference ? "Order #" + r.reference : "No order selected"}
            <span>·</span>
            <Clock3 />
            {age(r.createdAt)}
          </div>
        </div>
        {r.amount && <strong className="price">{money(r.amount)}</strong>}
      </div>
      <section className="message">
        <h3>
          <MessageSquareText />
          Customer message
        </h3>
        <p>{r.message}</p>
      </section>
      <div className="facts">
        <section>
          <h3>
            <Package />
            Order details
          </h3>
          {o ? (
            <dl>
              {[
                ["Product", o.product],
                ["Order total", money(o.totalCents)],
                ["Payment", o.refunded ? "Refunded" : human(o.payment)],
                ["Fulfillment", human(o.fulfillment)],
                ["Return", o.verifiedReturn ? "Verified" : "Not verified"],
                ...(r.confirmation?.action
                  ? [
                      [
                        "Confirmed",
                        r.confirmation.action === "refund"
                          ? money(r.confirmation.amount!) + " refund"
                          : "Cancellation",
                      ],
                    ]
                  : []),
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p>No linked order.</p>
          )}
        </section>
        <section>
          <h3>
            <ShieldCheck />
            Policy checks
          </h3>
          {checks.map(([ok, text], i) => (
            <div className="check" key={i}>
              {ok ? (
                <CircleCheck className="green" />
              ) : (
                <CircleAlert className="amber" />
              )}
              {text}
            </div>
          ))}
        </section>
      </div>
      {pending && p ? (
        <section className="decision">
          <h3>
            {manual
              ? "Manual follow-up"
              : cancel
                ? "Proposed cancellation"
                : "Proposed refund"}
          </h3>
          <p>
            {manual
              ? "Refer this request to support. No payment or order change will be made."
              : changed
                ? "The saved proposal no longer matches this order."
                : paid
                  ? "Cancel fulfillment only. Payment follow-up is required. No refund will be issued."
                  : cancel
                    ? "Stop fulfillment of this unpaid order."
                    : "Issue a full " +
                      money(p.amount!) +
                      " refund for order #" +
                      r.reference +
                      ". No refund has been issued yet."}
          </p>
          {changed && !manual && (
            <p role="alert">
              Order evidence changed. Approval will recheck the saved proposal.
              {typeof saved?.product === "string" &&
                saved.product !== o?.product && (
                  <>
                    {" "}
                    Original product: {saved.product}. Current product:{" "}
                    {o?.product}.
                  </>
                )}
            </p>
          )}
          {manual ? (
            <textarea
              aria-label="Referral note"
              placeholder="Required referral note"
              maxLength={2000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          ) : (
            <details>
              <summary>Add a decision note</summary>
              <textarea
                aria-label="Decision note"
                maxLength={2000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </details>
          )}
          <div className="actions">
            {!manual && (
              <button
                className="outline reject"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate("reject")}
              >
                <X />
                Reject
              </button>
            )}
            <button
              className="primary"
              disabled={mutation.isPending || (manual && !note.trim())}
              onClick={() => mutation.mutate(manual ? "refer" : "approve")}
            >
              {manual ? <ArrowUpRight /> : <Check />}
              {mutation.isPending
                ? "Saving…"
                : manual
                  ? "Refer to support"
                  : changed
                    ? "Revalidate proposal"
                    : "Approve " + action}
            </button>
          </div>
        </section>
      ) : (
        <section className="resolution" role="status">
          <h3>
            <History />
            {p ? human(p.status) : human(r.status)}
            {r.reviewer
              ? " by " + (labels[r.reviewer as Persona] ?? r.reviewer)
              : ""}
          </h3>
          <p>
            {r.decidedAt && new Date(r.decidedAt).toLocaleString() + " · "}
            {r.status === "executed"
              ? r.action === "refund"
                ? "Refund recorded."
                : o?.paymentFollowUp
                  ? "Order cancelled. Payment follow-up required."
                  : "Order cancelled."
              : r.status === "processing"
                ? "The agent is investigating."
                : reason(r.reason)}
          </p>
          {p?.note && <p>{p.note}</p>}
        </section>
      )}
      {mutation.error && (
        <p role="alert">
          {conflict
            ? "Decision conflict. The latest server state is shown."
            : mutation.error.message}
        </p>
      )}
      <details className="timeline" open={expand}>
        <summary>
          <Workflow />
          Tool timeline <span>{r.trace.length}</span>
          <ChevronDown />
        </summary>
        {r.runs.map((run) => (
          <p key={run.id}>
            {run.provider === "example"
              ? "Walkthrough example"
              : run.provider === "policy"
                ? "Concurrent refund policy check"
                : run.model}{" "}
            · {human(run.status)} {run.failureCode && human(run.failureCode)}
          </p>
        ))}
        {!r.trace.length && <p>No tool calls recorded.</p>}
        {r.trace.map((t) => (
          <details key={t.runId + t.sequence}>
            <summary>
              {t.sequence}. {t.tool} · {human(t.status)}
            </summary>
            <pre>
              {JSON.stringify(
                { input: t.input, result: t.result, failure: t.failureCode },
                null,
                2,
              )}
            </pre>
          </details>
        ))}
        {p && (
          <details>
            <summary>Saved proposal evidence · {p.policyVersion}</summary>
            <pre>{JSON.stringify(p.evidence, null, 2)}</pre>
          </details>
        )}
      </details>
    </article>
  );
}
