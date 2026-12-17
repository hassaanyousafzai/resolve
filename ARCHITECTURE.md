# Resolve architecture

Resolve records support decisions for a fictional USD store. A refund is a PostgreSQL row. Cancellation updates the order. Neither contacts a payment processor or carrier. The store assumptions are one full refund per order, a $25 automatic limit and explicit confirmation for automation. A paid cancellation flags payment follow-up.

## From complaint to decision

1. Next.js route handlers use [session, customer and reviewer](src/http/base.ts#L105) to verify the signed demo cookie and scope the caller. Visitors can choose any demo role. This simulates separate sessions and offers no assurance of real staff identity.
2. [begin](src/agent/lifecycle.ts#L37) serializes admission per customer. A customer and idempotency key identify one request. Changed input conflicts. Identical input returns the existing request. Admission writes the request and run together and enforces the shared model budget. It releases the lock before inference.
3. [runAgent](src/agent/runner.ts#L110) lets Gemini select tools. [validate and invoke](src/agent/tools.ts#L58) check strict schemas and use server context. The read tools list owned orders, fetch one order or assess eligibility. Missing and foreign orders look identical. The other tools request a refund, request cancellation or refer a case. None accepts a reviewer identity or approval flag. [trace](src/agent/runner.ts#L68) records structured calls and results by run and sequence. Eligibility is a snapshot and cannot authorize a write.
4. [submitAction](src/services/actions.ts#L217) locks the request and run, verifies authority and reloads owned facts. [evaluate](src/policies/store.ts#L58) determines denial, review or execution. For example, a confirmed, verified $19.99 return can execute. A damaged $129.99 keyboard needs a reviewer. An ambiguous complaint can only be referred when its proposal is null. Free text alone cannot supply confirmation.
5. [decide](src/services/actions.ts#L319) accepts the reviewer decision and optional note. Approval uses the stored proposal. It compares current facts and policy version with saved evidence and re-evaluates the rule and proposed action. A shipped order invalidates a pending cancellation. Rejection and referral never execute an action. The UI reads committed outcomes and polls for changes.

## API and framework choices

Next.js keeps the React console and Node handlers in one TypeScript project. A separate API server would add a network hop and a second release process without an independent consumer yet. Drizzle exposes explicit PostgreSQL transactions, and Zod validates untrusted arguments at runtime. The AI SDK handles provider messages while our service owns financial decisions. TanStack Query handles refresh and cache invalidation. Short polling keeps deployments simple at demo scale but adds reads and makes changes visible after a delay.

A customer POST creates a request with an idempotency key. An in-flight replay can return 202. The owner endpoint omits staff notes and traces. Reviewer list responses omit detailed histories so queue size stays bounded. The detail endpoint reads a consistent snapshot. A decision POST accepts a decision and note. A competing decision returns 409 and the committed result. The UI updates after server confirmation.

## Concurrency and recovery

[atomic, facts, execute and finish](src/services/actions.ts#L59) share one transaction for the business action, request outcome and execution audit. The review path includes the escalation transition. A failed audit insert rolls the action back. A separate error log alone cannot establish what happened if the connection dropped during commit.

| Competition | Serialization point | Durable check |
|---|---|---|
| Same submission key | Customer row during admission | Unique customer and key |
| Different requests for one order | Owned order row, followed by a separate refund query at READ COMMITTED | Unique refund per physical order and per request |
| Two reviewers | Escalation, then request, then order on approval | Pending-only update and immutable decision trigger |

The separate query gets a fresh statement snapshot after a lock wait. All writers changing eligibility must coordinate on the order row. Only one reviewer sees a pending case under lock. The loser receives HTTP 409 with the committed reviewer and time. Insertion-time audit timestamps avoid reporting a waiting transaction's start as its decision time. See [schema](src/db/schema.ts#L108) and [guard_proposal and immutable_proposal](drizzle/0000_common_colleen_wing.sql).

The v2 evidence snapshot includes the product name because the schema has no SKU or line-item revision. A rename therefore requires a fresh proposal. Prior versions cannot be approved. A production integration should compare immutable line-item identities and material revisions.

Concurrent HTTP submissions with distinct keys and the same confirmed refund payload each retain a request and run. Under the customer lock, admission looks for an active Google run for that order and fingerprint. A follower records a link in the audit log and polls without holding a connection between reads. It can only record a settled denial or manual review through the policy service. Both requests count toward admission limits. This saves provider capacity while adding some database reads. The order lock and unique constraint remain essential for dissimilar inputs.

Trace start and completion each briefly lock the run and check its deadline. The lock is released before tool execution. Recovery can therefore close interrupted calls without late workers overwriting the result. A provider timeout can occur after a tool commits. [reconcile](src/agent/lifecycle.ts#L190) preserves an existing outcome. If the request remains unresolved after failure it creates a manual case. A failed run and an executed request can therefore coexist. A process crash may require a same-key retry after expiry. The trace is separate from the financial transaction. Model output never proves payment.

## Three design decisions

- **Server policy over prompt-only instructions.** Explicit confirmation, ownership and monetary checks remain enforceable even for fabricated tool arguments. Conservative text matching sends some genuine requests to humans.
- **PostgreSQL locks over process-local mutexes.** Independent server instances coordinate on durable rows. Hot orders serialize and transactions must stay short. A unique refund alone would miss a competing cancellation.
- **Synchronous inference over a separate worker queue.** The assessment runs with one app and database. Slow calls consume a request slot and recovery after interruption depends on replay.

## Moving beyond the demo

Vercel and Supabase provide managed deployment and PostgreSQL for this demo. Function deadlines and pooled connection limits constrain synchronous work. At higher volume, choose a managed queue with dead-letter handling and a worker near the database over running a broker in-house. Keep the transactional outbox and reconciliation logic in our code because they encode business guarantees. Use OpenTelemetry instrumentation with managed metrics and log storage to reduce operational work. Self-hosting becomes attractive if data residency or retention costs justify it. Operational logs cannot substitute for transactionally recorded audit events.

Use an identity provider with staff entitlements, tenant isolation and authenticated customer confirmation. Put durable jobs behind an outbox with leases, bounded retries and a reconciliation worker. Persist a stable provider operation key before sending a payment. Reconcile signed callbacks and uncertain results against the provider before retrying. Local uniqueness alone cannot guarantee one external charge reversal.

Track latency, model errors, lock waits, stale runs and reconciliation backlog using request and run IDs. Redact complaints, credentials and tool payloads in operational logs. Restrict audit access and define retention and deletion procedures. Separate migration and runtime roles, limit pooled connections across instances, enforce spend caps and abuse controls, test backups and restore procedures, and isolate preview data from production.

## Evidence for review

- [Forged model arguments](tests/agent.test.ts#L67) and [forged approval](tests/services.test.ts#L423) exercise the trust boundary.
- [1049 and 1050 lock tests](tests/services.test.ts#L126) force overlapping PostgreSQL transactions. [Browser races](tests/home.spec.ts#L65) verify both screens.
- [Audit rollback](tests/services.test.ts#L221) and [trace failure after commit](tests/agent.test.ts#L258) distinguish two failure windows. See the [test report](README.md#milestone-6-regression-and-adversarial-checks) for reproduction.
