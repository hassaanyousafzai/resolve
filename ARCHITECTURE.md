# Resolve architecture

Resolve records support decisions for a fictional USD store. A refund is a PostgreSQL row. Cancellation updates the order. Neither contacts a payment processor or carrier. The store assumptions are one full refund per order, a $25 automatic limit and explicit confirmation for automation. A paid cancellation flags payment follow-up.

## From complaint to decision

1. Next.js route handlers use [session, customer and reviewer](src/http/base.ts#L99) to verify the signed demo cookie and scope the caller. Visitors can choose any demo role. This simulates separate sessions and offers no assurance of real staff identity.
2. [begin](src/agent/lifecycle.ts#L37) serializes admission per customer. A customer and idempotency key identify one request. Changed input conflicts. Identical input returns the existing request. Admission writes the request and run together and enforces the shared model budget. It releases the lock before inference.
3. [runAgent](src/agent/runner.ts#L70) lets Gemini select tools. [validate and invoke](src/agent/tools.ts#L57) check strict schemas and use server context. The read tools list owned orders, fetch one order or assess eligibility. Missing and foreign orders look identical. The other tools request a refund, request cancellation or refer a case. None accepts a reviewer identity or approval flag. [trace](src/agent/runner.ts#L34) records structured calls and results by run and sequence. Eligibility is a snapshot and cannot authorize a write.
4. [submitAction](src/services/actions.ts#L215) locks the request and run, verifies authority and reloads owned facts. [evaluate](src/policies/store.ts#L58) determines denial, review or execution. For example, a confirmed, verified $19.99 return can execute. A damaged $129.99 keyboard needs a reviewer. An ambiguous complaint can only be referred when its proposal is null. Free text alone cannot supply confirmation.
5. [decide](src/services/actions.ts#L317) accepts the reviewer decision and optional note. Approval uses the stored proposal. It compares current facts and policy version with saved evidence and re-evaluates the rule and proposed action. A shipped order invalidates a pending cancellation. Rejection and referral never execute an action. The UI reads committed outcomes and polls for changes.

## Concurrency and recovery

[atomic, facts, execute and finish](src/services/actions.ts#L59) share one transaction for the business action, request outcome and execution audit. The review path includes the escalation transition. A failed audit insert rolls the action back. A separate error log alone cannot establish what happened if the connection dropped during commit.

| Competition | Serialization point | Durable check |
|---|---|---|
| Same submission key | Customer row during admission | Unique customer and key |
| Different requests for one order | Owned order row, followed by a separate refund query at READ COMMITTED | Unique refund per physical order and per request |
| Two reviewers | Escalation, then request, then order on approval | Pending-only update and immutable decision trigger |

The separate query gets a fresh statement snapshot after a lock wait. All writers changing eligibility must coordinate on the order row. Only one reviewer sees a pending case under lock. The loser receives HTTP 409 with the committed reviewer and time. Insertion-time audit timestamps avoid reporting a waiting transaction's start as its decision time. See [schema](src/db/schema.ts#L108) and [guard_proposal and immutable_proposal](drizzle/0000_common_colleen_wing.sql).

A provider timeout can occur after a tool commits. [reconcile](src/agent/lifecycle.ts#L155) preserves an existing outcome. If the request remains unresolved after failure it creates a manual case. A failed run and an executed request can therefore coexist. A process crash may require a same-key retry after expiry. The trace is separate from the financial transaction. Model output never proves payment.

## Three design decisions

- **Server policy over prompt-only instructions.** Explicit confirmation, ownership and monetary checks remain enforceable even for fabricated tool arguments. Conservative text matching sends some genuine requests to humans.
- **PostgreSQL locks over process-local mutexes.** Independent server instances coordinate on durable rows. Hot orders serialize and transactions must stay short. A unique refund alone would miss a competing cancellation.
- **Synchronous inference over a separate worker queue.** The assessment runs with one app and database. Slow calls consume a request slot and recovery after interruption depends on replay.

## Moving beyond the demo

Use an identity provider with staff entitlements, tenant isolation and authenticated customer confirmation. Put durable jobs behind an outbox with leases, bounded retries and a reconciliation worker. Persist a stable provider operation key before sending a payment. Reconcile signed callbacks and uncertain results against the provider before retrying. Local uniqueness alone cannot guarantee one external charge reversal.

Track latency, model errors, lock waits, stale runs and reconciliation backlog using request and run IDs. Redact complaints, credentials and tool payloads in operational logs. Restrict audit access and define retention and deletion procedures. Separate migration and runtime roles, limit pooled connections across instances, enforce spend caps and abuse controls, test backups and restore procedures, and isolate preview data from production.

## Evidence for review

- [Forged model arguments](tests/agent.test.ts#L67) and [forged approval](tests/services.test.ts#L423) exercise the trust boundary.
- [1049 and 1050 lock tests](tests/services.test.ts#L126) force overlapping PostgreSQL transactions. [Browser races](tests/home.spec.ts#L65) verify both screens.
- [Audit rollback](tests/services.test.ts#L221) and [trace failure after commit](tests/agent.test.ts#L258) distinguish two failure windows. See the [test report](README.md#milestone-6-regression-and-adversarial-checks) for reproduction.
