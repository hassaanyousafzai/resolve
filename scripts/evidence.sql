\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
-- A reference can repeat across fixtures. Group on the physical order.
SELECT o.reference, o.fulfillment, o.payment_follow_up, count(f.id) AS refunds,
       coalesce(sum(f.amount_cents),0) AS refunded_cents,
       (SELECT count(*) FROM audit_logs a JOIN support_requests s ON s.id=a.request_id
        WHERE s.customer_id=o.customer_id AND a.details->>'orderId'=o.id::text
          AND a.event='refund.executed') AS execution_events
FROM orders o JOIN customers c ON c.id=o.customer_id
LEFT JOIN refunds f ON f.order_id=o.id
WHERE c.fixture=:'fixture'
GROUP BY o.id ORDER BY o.reference;

SELECT r.id AS request, c.name AS customer, o.reference, r.status,
       r.outcome->>'reason' AS reason, g.status AS run, g.failure_code,
       e.status AS decision, e.reviewer, e.decided_at,
       (SELECT string_agg(t.tool||'/'||t.status,', ' ORDER BY t.sequence)
        FROM tool_calls t WHERE t.run_id=g.id) AS trace,
       (SELECT string_agg(a.event,', ' ORDER BY a.created_at,a.id)
        FROM audit_logs a WHERE a.request_id=r.id) AS audit
FROM support_requests r JOIN customers c ON c.id=r.customer_id
LEFT JOIN agent_runs g ON g.request_id=r.id
LEFT JOIN escalations e ON e.request_id=r.id
LEFT JOIN orders o ON o.id=coalesce(e.order_id,r.selected_order_id,(r.outcome->>'orderId')::uuid)
WHERE c.fixture=:'fixture' ORDER BY r.created_at;
COMMIT;
