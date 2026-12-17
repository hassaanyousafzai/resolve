\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT current_database(),version();
SELECT
 (SELECT count(*) FROM (SELECT order_id FROM refunds GROUP BY order_id HAVING count(*)>1) d) duplicate_orders,
 (SELECT count(*) FROM refunds WHERE amount_cents<=0) nonpositive,
 (SELECT count(*) FROM refunds f JOIN orders o ON f.order_id=o.id WHERE f.amount_cents>o.paid_cents) overpaid,
 (SELECT count(*) FROM refunds f LEFT JOIN orders o ON f.order_id=o.id AND f.customer_id=o.customer_id LEFT JOIN support_requests r ON f.request_id=r.id AND r.customer_id=f.customer_id WHERE o.id IS NULL OR r.id IS NULL) orphan_refunds,
 (SELECT count(*) FROM tool_calls t LEFT JOIN agent_runs g ON t.run_id=g.id WHERE g.id IS NULL) orphan_calls,
 (SELECT count(*) FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace AND NOT convalidated) invalid_fk;
SELECT left(c.fixture,8) fixture,o.reference,left(g.id::text,8) run,g.model,g.status,g.failure_code,
 (SELECT string_agg(t.tool||'/'||t.status,',' ORDER BY t.sequence) FROM tool_calls t WHERE t.run_id=g.id) tools,
 r.status,r.outcome->>'reason' reason,e.status,e.reviewer,f.amount_cents,
 (SELECT string_agg(a.actor||'/'||a.event,',' ORDER BY a.created_at) FROM audit_logs a WHERE a.request_id=r.id) events,
 g.created_at<=g.ended_at as ordered
FROM support_requests r JOIN customers c ON c.id=r.customer_id
JOIN agent_runs g ON g.request_id=r.id LEFT JOIN escalations e ON e.request_id=r.id
LEFT JOIN refunds f ON f.request_id=r.id
LEFT JOIN orders o ON o.id=coalesce(r.selected_order_id,e.order_id)
WHERE c.fixture=:'fixture' ORDER BY r.created_at;
COMMIT;
