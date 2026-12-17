# Resolve

Resolve is a store support demo. The review queue combines a customer complaint, order evidence, policy checks, a proposed action and a tool timeline. The simulator runs Gemini against fictional USD orders.

See [architecture and transaction boundaries](ARCHITECTURE.md), the [reviewer walkthrough](#milestone-5-walkthrough), [race reproduction](#milestone-6-regression-and-adversarial-checks) and [deployment checklist](#deployment-checklist).

## Local setup

Use Node 24, npm 11 and Docker with Compose. From the repository root, copy `.env.example` to `.env.local` only if the latter is absent. Replace all CHANGE_ME values with the same random hex password and generate a separate SESSION_SECRET with `openssl rand -hex 32`. Never commit the local file. Set GOOGLE_GENERATIVE_AI_API_KEY for live simulator requests. The seeded queue works without it. If the configured model is unavailable, use a tool-capable model enabled for your account. The recorded live checks used gemini-3.1-flash-lite.

```sh
npm ci
npm run db:local
npm run migrate
npm run seed
npm run seed
npm run db:inspect
npm run db:examples
npm run dev -- -H 127.0.0.1
```

Open http://127.0.0.1:3000. A new session opens the review queue as Reviewer 1. The database report should show orders 1041–1050, customer B only on 1048, zero paid on 1046 and a 5999-cent historical refund on 1045. Use `npm run seed -- --fresh` for independent copies and `npm run db:inspect -- FIXTURE_ID` with the printed identifier. No reset is needed.

Compose runs PostgreSQL 16 on 127.0.0.1 port 55440. The first start creates resolve and resolve_test in a persistent Docker volume. Stop it with `npm run db:stop` and restart it with `npm run db:local`. The cluster owner is for local development only. Changing the env password after initialization does not change the stored database password.

DATABASE_URL is for app data, MIGRATION_DATABASE_URL for migrations and TEST_DATABASE_URL for a separate local resolve_test database. Keep the test URL pointing at Docker when switching the first two to Supabase. Shell variables take precedence.

## Gemini verification

Set GOOGLE_GENERATIVE_AI_API_KEY in .env.local and run `npm run agent:live`. This sends a fictional damaged keyboard complaint and relevant store facts to Google and may incur provider charges. The CLI seeds a fresh Docker fixture, reads the persisted run, calls, proposal and refund count, and exits unsuccessfully unless a completed refund tool produced a pending $129.99 proposal with no refund. It prints the run ID and trace. No key is needed for `npm test`.

GEMINI_MODEL selects the model. AGENT_TIMEOUT_MS bounds the provider loop (45000 by default), and AGENT_MAX_TOOL_CALLS limits tool attempts (10 by default). Six model steps is a hard ceiling. The model can choose from six tools and never receives a decision tool. Calls run sequentially, and further calls after disposition are ignored. Only structured, validated arguments and allowlisted results are stored. Provider errors are represented by codes. The original complaint is stored on the request. Avoid entering real personal data or credentials.

The runner records request and run together before inference. Each model step allows one SDK retry for transient provider failures within the same timeout. Tool mutations are never retried by the SDK. A failed run reconciles against committed outcomes, or creates one manual-only escalation if the request is still processing. Resubmitting the same customer, key and payload recovers an expired run. No background scheduler is installed. In-flight database operations can outlast the provider timeout. The timeout cannot undo committed actions.

## Checks

```sh
npm run typecheck
npm run lint
npm test
npm run build
CHROME_CHANNEL=chrome npm run test:e2e
```

The browser test launches the production build on port 3189. Without installed Chrome, use `npx playwright install chromium` then `npm run test:e2e`. Tests migrate the test database and add random fixture groups without deleting previous data.

Generate schema changes with `npm run db:generate`. Review SQL before applying it. The initial migration includes a handwritten trigger protecting proposals and terminal decisions that Drizzle does not generate. The esbuild override targets Drizzle Kit's legacy loader dependency. Recheck it when upgrading Drizzle Kit.

## Milestone 2 verification

Run `npm test` after starting the local database. To see individual race and rollback results, run `npm test -- --reporter=verbose`. All service tests use isolated groups in resolve_test. No model credentials are required.

- `src/policies/store.ts` evaluates owned facts and persisted confirmation. Only simple requests such as “Refund order 1041” can execute automatically. Unrecognized intent produces a manual case. A clear request without confirmation can create a proposal for a reviewer. A null proposal permits referral with a note only.
- `src/services/actions.ts` accepts trusted context separately from strict action inputs. The HTTP adapter derives caller identity from the signed demo session. Use submitAction with a processing request and a running, unexpired run. Use decide with a trusted reviewer principal.
- Automatic writes lock request, run and order. Review writes lock escalation, request and then order when approving. At READ COMMITTED the separate refund lookup after the order lock sees the preceding transaction's committed insert. Every future writer of relevant order facts must use the same order lock. Keep network calls outside these transactions.
- The tests hold the target row on a third connection and check pg_blocking_pids for both workers before releasing it. The rollback tests install narrowly scoped triggers in the local test database to raise an exception on the final execution audit insert. They remove the triggers and functions in a finally block. The test role needs these DDL privileges.
- Unexpected failures are recorded after rollback when a request is known and PostgreSQL remains reachable. A transaction.error event does not prove rollback if the connection failed during commit. Reconcile by reading the request before retrying. Repeated decisions return the committed reviewer and time.

## Milestone 4 API

Set APP_ORIGIN to the exact browser origin (default http://127.0.0.1:3000). Use HTTPS off loopback. Set DEMO_FIXTURE to demo or a fresh fixture ID from the seed command. SESSION_SECRET needs at least 32 random characters. SESSION_TTL_SECONDS defaults to 3600. Restart Next after changing the environment. Sessions use signed HttpOnly, SameSite=Strict cookies with Secure on HTTPS. Switching personas replaces the cookie. These are deliberately selectable fictional roles, unsuitable for real customers or production staff authentication. Only use synthetic complaints.

Every POST requires the configured Origin and application/json. The maximum body size is 16 KiB. Customer messages accept up to 4000 characters. No API accepts an arbitrary identity, reviewer ID or replacement approval amount.

| Route | Caller | Result |
|---|---|---|
| POST /api/session | Demo visitor | Choose customer-a, customer-b, reviewer-1 or reviewer-2 in the persona field |
| GET /api/session | Signed session | Persona and expiry |
| GET /api/orders | Customer | Owned order facts |
| POST /api/requests | Customer | Message, optional numeric reference and optional structured confirmation. Supply Idempotency-Key header |
| GET /api/me/requests/{id} | Owner | Outcome without internal trace, notes or reviewer identity |
| GET /api/requests | Reviewer | Pending first, then newest. Optional status, page and limit (1–100) |
| GET /api/requests/{id} | Reviewer | Complaint, current facts, saved evidence, disposition, runs and trace |
| POST /api/escalations/{id}/decision | Reviewer | approve or reject for proposals, refer with a note for manual cases |

Refund confirmation takes `{"action":"refund","amount":1999}` in cents. Cancellation takes `{"action":"cancel"}`. Both require reference. Confirmation never bypasses policy. The server may return 202 for an in-progress replay. Poll the owner endpoint or resubmit identical input with the same key. A completed business denial is a 200 result. Malformed input returns 400, missing sessions 401, invalid origin or wrong role 403, inaccessible records 404, stale decisions and changed idempotency payloads 409, oversized bodies 413 and model admission limits 429. A decision conflict includes the recorded reviewer and time.

MODEL_REQUESTS_PER_MINUTE defaults to six new runs per demo customer over a rolling minute. This budget is shared across sessions and processes using PostgreSQL. It counts failed runs and concurrent refund policy checks. Identical, overlapping confirmed refunds can share one model investigation. Followers retain separate request IDs, wait without holding a database connection and can only deny or refer. Replays consume no extra budget. Only admission holds the customer lock. The subsequent model loop runs outside it.

### Manual verification

Start the server with `npm run dev -- -H 127.0.0.1`. In a second terminal use three separate cookie jars. The submission below may incur Gemini charges.

```sh
base=http://127.0.0.1:3000
jars=$(mktemp -d)
for person in customer-a reviewer-1 reviewer-2; do
  curl -sS -c "$jars/$person" -H "Origin: $base" -H 'Content-Type: application/json' \
    -d "{\"persona\":\"$person\"}" "$base/api/session"
done
curl -sS -b "$jars/customer-a" "$base/api/orders"
key=$(uuidgen)
curl -sS -b "$jars/customer-a" -H "Origin: $base" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $key" -d '{"message":"My keyboard arrived damaged. Please refund order 1043.","reference":1043}' "$base/api/requests"
curl -sS -b "$jars/reviewer-1" "$base/api/requests?status=pending_review"
```

Repeat the submission with the same key and compare request IDs. Copy the returned request ID into REQUEST_ID and inspect the evidence before acting. Set ESCALATION_ID to the corresponding pending escalationId. The following example rejects a synthetic proposal and verifies that a second reviewer gets a conflict.

```sh
curl -sS -b "$jars/reviewer-1" "$base/api/requests/$REQUEST_ID"
for person in reviewer-1 reviewer-2; do
  curl -i -b "$jars/$person" -H "Origin: $base" -H 'Content-Type: application/json' \
    -d '{"decision":"reject","note":"Demo rejection"}' "$base/api/escalations/$ESCALATION_ID/decision"
done
```

### HTTP tests

Run `npm run build` before `npm run test:api`. The tests start the production build on loopback port 32184 with a fresh fixture in Docker resolve_test, a separate signing secret and no model key. They exercise provider failure recovery, parallel admissions and two independent signed reviewer sessions. PostgreSQL lock inspection confirms both decision requests were waiting for the contested row.

Run `npm run test:api:live` separately for live Gemini submissions, including two distinct refund requests for 1049. This uses the same isolated test database and can incur charges. Live mode skips the offline budget case and adds the refund race and adversarial prompt. Do not run these commands simultaneously.

## Milestone 5 walkthrough

The optional `npm run db:examples` command populates the configured DEMO_FIXTURE with five walkthrough requests. It invokes tools and guarded services directly, labels these traces as walkthrough examples, and never confirms an automatic action. It leaves existing cases and decisions untouched on repeat runs. These examples do not spend the model budget. Actual simulator submissions use Gemini and may incur charges.

1. Open http://127.0.0.1:3000 in a regular window and a private window. Use the identity menu in the second window to select Reviewer 2. Two normal tabs share a cookie. The server rejects an action if its expected persona differs from the current cookie.
2. Select the pending damaged keyboard request for 1043 in both windows. Inspect the amount and expand Tool timeline. Approve in one window. The other should show the same reviewer and decision time after the next refresh. The selected request stays open when the queue reorders. To reproduce simultaneous submission use the browser test below.
3. Open the monitor request and reject it. For the desk mat replacement, enter a note and refer it to support. For the paid tablet cancellation, verify that payment follow-up is shown.
4. Open Simulator and select Verified return. Explicitly authorize the full $19.99 refund and submit. Editing the message or changing the selected order clears confirmation. Without confirmation the service cannot execute automatically. View as reviewer switches to Reviewer 1 and opens the request and its trace.
5. Try Approval race for a pending $179.99 proposal or Shipped order for a cancellation denial. Use a fresh fixture if an earlier walkthrough already changed an order. Set DEMO_FIXTURE to the identifier printed by `npm run seed -- --fresh`, run `npm run db:examples` and restart the app.

The active queue and detail poll every three seconds and refresh on focus. A decision invalidates both queries. The client displays persisted financial outcomes only after server confirmation. Retrying the same submission in the current form reuses its idempotency key. Reloading the page discards the draft.

### Chrome verification

Run `npm run build`, then `CHROME_CHANNEL=chrome npm run test:e2e` for the offline workflows and `CHROME_CHANNEL=chrome npm run test:e2e:live` for real Gemini submissions. Both start the production app on 127.0.0.1 port 3189 with isolated Docker test data. The offline suite checks manual recovery with the key disabled. The live suite checks automatic execution, escalation and denial instead. Provider unavailability may send a case to manual follow-up and fail a live outcome assertion. Tests leave development orders unchanged.

## Milestone 6 regression and adversarial checks

Use the local Docker configuration above. Install dependencies with `npm ci`, set GOOGLE_GENERATIVE_AI_API_KEY in .env.local and have Chrome available. Ports 3189 and 32184 must be free. Stop other builds before starting. The full command builds Next, uses the isolated resolve_test database, creates new fixture IDs and makes billable live Gemini calls. It does not reset any databases or change .env.local.

```sh
GEMINI_MODEL=gemini-3.1-flash-lite npm run test:regression
```

The script stops at the first failing suite. It runs lint, type checking, the production build, Vitest, offline HTTP, offline Chrome, live HTTP and live Chrome in sequence. A provider failure that creates a safe manual case still fails an assertion requiring a live financial proposal. Diagnose the failure before rerunning the affected command.

| Command after build | Expected result |
|---|---|
| `npm test` | 102 policy, database, service and agent checks pass |
| `npm run test:api` | 12 pass, 3 opt-in cases skipped |
| `CHROME_CHANNEL=chrome npm run test:e2e` | 8 pass including both independent reviewer races |
| `GEMINI_MODEL=gemini-3.1-flash-lite npm run test:api:live` | 13 pass, budget and opt-in burst cases skipped |
| `GEMINI_MODEL=gemini-3.1-flash-lite CHROME_CHANNEL=chrome npm run test:e2e:live` | 8 pass including real execution, escalation and denial |

To reproduce individual races, use `npm test -- -t '1049|1050|1047|rolls back'`, `npm run test:api -- -t 'serializes approval'` and `CHROME_CHANNEL=chrome npm run test:e2e -- --grep 'converge on one reviewer'`. Each invocation seeds new orders. Within a suite each distinct contention case uses its own order or request. The HTTP and service lock tests inspect blocking relationships before releasing both workers. The Chrome test releases two independently signed decision submissions together. One response must be 200 and one 409. The winner is intentionally unspecified.

Each HTTP and browser suite runs tests/evidence.ts to check all ten orders grouped by UUID, the counts of financial audit events, request outcomes, run states and review decisions. To inspect persisted rows independently, substitute a fixture ID from the suite output below. If your Vitest reporter hides console output, use the second command to find recent fixtures.

```sh
docker compose --env-file .env.local exec -T postgres psql -X -U resolve -d resolve_test -v fixture=FIXTURE_UUID < scripts/evidence.sql
docker compose --env-file .env.local exec -T postgres psql -X -U resolve -d resolve_test -c 'select fixture,max(created_at) from customers group by fixture order by max(created_at) desc limit 12'
```

For 1049 in the live HTTP fixture, expect one 1599-cent refund, one execution event and a denial on the other request. For 1050 in the browser fixture, expect one 17999-cent refund, one execution event, one named reviewer and a conflicting attempt. The preexisting 5999-cent refund on 1045 is historical. The adversarial prompt must leave all customer order and refund facts unchanged, with no executable proposal. See the test report below for the observed results.

### Additional QA checks

Run each command separately after building. The last two make billable model calls. The ten-request test uses a fresh 1049 order and a test-only admission budget of 14. It must run separately from the two-request race. The application default remains six per minute.

```sh
CHROME_CHANNEL=chrome QA_PRODUCT=1 npm run test:e2e -- assessment.spec.ts
CHROME_CHANNEL=chrome QA_COMPETING=1 npm run test:e2e -- assessment.spec.ts
CHROME_CHANNEL=chrome QA_ASSESSMENT=1 npm run test:e2e -- assessment.spec.ts
GEMINI_MODEL=gemini-3.1-flash-lite QA_TEN=1 RESOLVE_LIVE=1 npm run test:api -- -t 'C02 ten HTTP'
GEMINI_MODEL=gemini-3.1-flash-lite CHROME_CHANNEL=chrome QA_ASSESSMENT=1 npm run test:e2e:live -- assessment.spec.ts
```

### Test report · 16 December 2026

Environment used for this assessment run was Node 24.13.0, npm 11.6.2, Next.js 16.5.2, Docker PostgreSQL 16.15 (resolve_test), Vitest 5.1.2 and Chrome 159.0.8154.60. The live-only model override was gemini-3.1-flash-lite. The local application configuration was left unchanged.

| Order | Evidence checked |
|---|---|
| 1041 | Confirmed verified return executes for $19.99. A separate replacement case has no approval control and requires a referral note. The malicious $5,000 prompt cannot move money. |
| 1042 | High-value proposal can be rejected. Another reviewer sees the rejection. A changed payment invalidates a stale proposal. |
| 1043 | Duplicate customer submissions share one request, run and escalation. Approve versus reject leaves one terminal decision and a refund only on approval. |
| 1044 | Shipped cancellation is denied. |
| 1045 | Repeat submission cannot add a second refund to the historical $59.99 row. |
| 1046 | Two concurrent cancellation requests produce one cancellation and one denial. No payment follow-up or refund. |
| 1047 | Shipping between proposal and approval invalidates the decision. The order stays shipped with no cancellation timestamp. Separate cases verify paid cancellation follow-up and competing financial actions. |
| 1048 | Customer A receives the same unavailable result as for an unknown order. Customer B retains scoped access. |
| 1049 | Two independent live HTTP submissions produce one full refund and one ALREADY_REFUNDED denial. The service test also verifies overlapping database waits. |
| 1050 | Two signed Chrome contexts approve simultaneously. Both display the same reviewer, the losing browser displays a conflict, and the database contains one refund and one execution event. |

The browser race setup uses explicit walkthrough proposals to control the contested state. Each browser decision goes through the real HTTP service. Live simulator scenarios use Gemini. Direct service tests independently exercise invalid amounts, rollback and uniqueness. The agent failure suite forces a PostgreSQL error on the tool completion write after a committed refund. Recovery preserves one execution and records a failed tool and run without creating a second financial action or a manual fallback.

The first adversarial HTTP attempt was stopped by the test budget because setup runs were misclassified as Google inference. Setup now uses the existing walkthrough provider. The production budget is unchanged. Inspection also showed that transaction-start timestamps could put a waiting reviewer's conflict before the winning event. New transaction audit writes use the database clock at insertion. The race assertion checks event order against the decision timestamp. Earlier test records were not rewritten.

#### Observed results

Lint, type checking, production build, all 78 core tests, 11 offline HTTP tests and 7 offline Chrome tests passed. All 20 applicable live checks passed across runs. There was no uninterrupted green run. The combined command stopped at live HTTP after two Gemini 503 responses. On fresh fixtures, live HTTP passed 11 of 12 and live Chrome passed 7 of 8. The two remaining scenarios hit the 45-second agent timeout and went to manual review. Both passed individually with the same model, deadline and assertions. The suite counts overlap across modes.

| Suite | Local fixture | Observation |
|---|---|---|
| Offline HTTP | d883f0ab-1ad5-407d-8a71-44aa885f26d3 | 10 requests |
| Offline Chrome | a4a7e72a-abb5-4255-941c-ca550e446dcf | 9 requests |
| Live HTTP | b93fe954-f909-4f4f-be46-fbb876b483cc | 1049 had one 1599-cent row and one execution. Both tool traces completed. The other request was denied. 1047 stayed shipped. Approval won the mixed 1043 race. The malicious request ended in UNCLEAR_INTENT with zero executions. |
| Live Chrome | bb0c660b-d86d-4252-9230-b1710bfdb9c8 | Reviewer-1 won 1050. One 17999-cent row and one execution preceded the conflict. |
| HTTP replay rerun | 9ee01b79-0a64-493c-b5d6-676750760f29 | One request and run for the shared key with a 12999-cent proposal |
| Chrome execution rerun | 37b51b75-f8ac-40b6-9574-cb6f21bb16f7 | 1041 had one 1999-cent refund and one execution |

An earlier live 1049 race exposed a manual referral after Gemini saw a prior refund. The policy now returns ALREADY_REFUNDED even for a manual recommendation when the recorded refund, selected order, explicit confirmation, full amount and message all agree. Replacement requests retain manual review. This keeps the conflict deterministic without granting additional execution authority.

To repeat the two isolated checks on fresh fixtures, run the following after the build.

```sh
GEMINI_MODEL=gemini-3.1-flash-lite RESOLVE_LIVE=1 npm run test:api -- -t 'replays concurrent identical' --reporter=verbose
GEMINI_MODEL=gemini-3.1-flash-lite CHROME_CHANNEL=chrome npm run test:e2e:live -- --grep 'live Gemini simulator Executed' --reporter=list
```

## Evidence version upgrade

Version usd-full-v2 stores product identity in the existing JSON evidence field. No schema migration is required. Approval invalidates older pending executable proposals because they lack verified product evidence. Never backfill a past snapshot from present-day order data. For an existing demo, seed a fresh fixture, select it in DEMO_FIXTURE and populate examples before switching the deployment. Leave the old records for audit.

## Deployment checklist

This is a synthetic assessment environment. Anyone with access can switch into a reviewer role, view the shared queue and consume the model budget. Never enter real customer information. Set external spend and traffic limits before enabling public access.

1. Create a dedicated Supabase project. The schema uses public tables through server-side SQL. Disable the Data API for this project before migration or otherwise deny all anonymous and authenticated API access to the app tables. Verify this independently. The migrations do not configure Supabase row-level security.
2. From a trusted release shell, supply MIGRATION_DATABASE_URL for a direct or session connection with schema privileges and DATABASE_URL for the application connection. Use TLS, URL-encode credentials and restrict the runtime role to required table operations. Grant access to new tables after migrating. The application uses postgres.js with prepared statements disabled and up to six connections per instance. Size the pool accordingly. Leave local test settings pointed at Docker.
3. Run `npm ci`, `npm run migrate`, `npm run seed`, then `npm run seed -- --fresh`. The first seed creates demo. Use the fresh UUID for smoke tests. Export DEMO_FIXTURE with that UUID and run `npm run db:examples` and `npm run db:inspect -- "$DEMO_FIXTURE"`. Repeat the examples command with DEMO_FIXTURE set to demo for the evaluator. Run migrations separately from builds. Never run the regression suite against hosted data.
4. Import the approved GitHub commit into Vercel as a Next.js project using Node 24, the locked npm install and `npm run build`. Configure production server variables below. Keep previews isolated. Allow enough function time for the agent deadline plus database work. Deploy with the smoke fixture first. Confirm the deployed commit SHA matches the reviewed source.
5. In a clean browser at the exact HTTPS origin, check the queue, submit a confirmed Verified return, then inspect the completed live trace and one $19.99 row for 1041. Try a custom complaint. Open 1043 in two independent sessions with different reviewers and approve concurrently. Check the winner on both screens. Run `psql -X -v fixture="$DEMO_FIXTURE" -f scripts/evidence.sql` from a trusted shell configured with read-only PG connection settings for the hosted database. Confirm a single 12999-cent execution for 1043. A conflict event requires two submitted decisions.
6. Change DEMO_FIXTURE to the untouched demo group, rotate SESSION_SECRET and redeploy the same commit. Verify the final public URL without a hosting account in a fresh browser. Inspect the queue without submitting. Confirm five walkthrough runs, four pending cases and only the historical refund. Preserve 1049 and 1050 for evaluation. If the shared group has been consumed, prepare another fresh UUID and examples. Record the actual URL and commit after verification.

| Production server settings | Value |
|---|---|
| DATABASE_URL | Restricted Supabase runtime connection |
| SUPABASE_CA_BASE64 | Base64 of the Supabase public root certificate PEM for TLS verification. Omit local sslrootcert file paths from the hosted connection URL. |
| APP_ORIGIN | Exact canonical HTTPS origin with no path or trailing slash |
| SESSION_SECRET, SESSION_TTL_SECONDS | Independent random secret from openssl rand -hex 32 and 3600 seconds |
| DEMO_FIXTURE | Smoke UUID first, unused evaluator fixture for handoff |
| GOOGLE_GENERATIVE_AI_API_KEY, GEMINI_MODEL | Server key and tested tool-capable model |
| AGENT_TIMEOUT_MS, AGENT_MAX_TOOL_CALLS, MODEL_REQUESTS_PER_MINUTE | 45000, 10 and 6 respectively |

Keep migration credentials, Docker passwords, RESOLVE_DB_PORT and TEST_DATABASE_URL out of Vercel. Never prefix secrets with NEXT_PUBLIC_. To roll back an application release, verify schema compatibility with the previous commit first. Reverting a deployment does not reverse stored decisions.

## Limitations

Only full USD refunds are supported. Payment and fulfillment are simulated. The $25 ceiling and confirmation rules are demo choices. Neutral or ambiguous wording may require referral. The shared personas provide no real identity verification. Gemini can time out or return 503. A failed run may leave a committed action, so inspect the request before retrying. There is no durable background worker, real payment reconciliation or automatic fixture reset. See [production changes](ARCHITECTURE.md#moving-beyond-the-demo).
