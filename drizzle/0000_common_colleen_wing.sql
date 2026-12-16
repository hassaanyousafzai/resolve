CREATE TYPE "public"."action" AS ENUM('refund', 'cancel');--> statement-breakpoint
CREATE TYPE "public"."actor" AS ENUM('customer', 'agent', 'reviewer', 'system');--> statement-breakpoint
CREATE TYPE "public"."decision" AS ENUM('pending', 'approved', 'rejected', 'invalidated', 'referred');--> statement-breakpoint
CREATE TYPE "public"."disposition" AS ENUM('received', 'processing', 'executed', 'denied', 'pending_review', 'rejected', 'invalidated', 'referred');--> statement-breakpoint
CREATE TYPE "public"."fulfillment" AS ENUM('processing', 'shipped', 'delivered', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."payment" AS ENUM('paid', 'unpaid');--> statement-breakpoint
CREATE TYPE "public"."progress" AS ENUM('running', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."source" AS ENUM('automatic', 'reviewer');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" "actor" NOT NULL,
	"actor_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"event" text NOT NULL,
	"details" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tool_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"run_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"call_id" text NOT NULL,
	"tool" text NOT NULL,
	"input" jsonb,
	"redacted_result" jsonb,
	"status" "progress" DEFAULT 'running' NOT NULL,
	"failure_code" text,
	"ended_at" timestamp with time zone,
	CONSTRAINT "tool_calls_run_id_sequence_unique" UNIQUE("run_id","sequence"),
	CONSTRAINT "tool_calls_run_id_call_id_unique" UNIQUE("run_id","call_id"),
	CONSTRAINT "call_end" CHECK ("tool_calls"."sequence">0 AND ("tool_calls"."status"='running')=("tool_calls"."ended_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fixture" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "customers_fixture_name_unique" UNIQUE("fixture","name")
);
--> statement-breakpoint
CREATE TABLE "escalations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"order_id" uuid,
	"action" "action",
	"amount_cents" integer,
	"evidence" jsonb NOT NULL,
	"policy_version" text NOT NULL,
	"reason" text NOT NULL,
	"status" "decision" DEFAULT 'pending' NOT NULL,
	"reviewer" text,
	"decided_at" timestamp with time zone,
	"note" text,
	CONSTRAINT "escalations_request_id_unique" UNIQUE("request_id"),
	CONSTRAINT "proposal" CHECK (("escalations"."action" IS NULL OR "escalations"."order_id" IS NOT NULL) AND CASE WHEN "escalations"."action"='refund' THEN coalesce("escalations"."amount_cents",0)>0 ELSE "escalations"."amount_cents" IS NULL END AND CASE WHEN "escalations"."action" IS NULL THEN "escalations"."status" IN ('pending','referred') ELSE "escalations"."status"<>'referred' END),
	CONSTRAINT "review" CHECK (("escalations"."status"='pending')=("escalations"."decided_at" IS NULL) AND ("escalations"."status"='pending')=("escalations"."reviewer" IS NULL) AND ("escalations"."status"<>'referred' OR length(trim(coalesce("escalations"."note",'')))>0))
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"customer_id" uuid NOT NULL,
	"reference" integer NOT NULL,
	"product" text NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"total_cents" integer NOT NULL,
	"paid_cents" integer NOT NULL,
	"payment" "payment" NOT NULL,
	"fulfillment" "fulfillment" NOT NULL,
	"verified_return" boolean DEFAULT false NOT NULL,
	"cancelled_at" timestamp with time zone,
	"payment_follow_up" boolean DEFAULT false NOT NULL,
	CONSTRAINT "orders_customer_id_reference_unique" UNIQUE("customer_id","reference"),
	CONSTRAINT "orders_id_customer_id_unique" UNIQUE("id","customer_id"),
	CONSTRAINT "valid_payment" CHECK ("orders"."currency"='USD' AND "orders"."total_cents">0 AND (("orders"."payment"='paid' AND "orders"."paid_cents"="orders"."total_cents") OR ("orders"."payment"='unpaid' AND "orders"."paid_cents"=0))),
	CONSTRAINT "valid_fulfillment" CHECK (("orders"."fulfillment"='cancelled')=("orders"."cancelled_at" IS NOT NULL) AND (NOT "orders"."verified_return" OR "orders"."fulfillment"='delivered') AND (NOT "orders"."payment_follow_up" OR ("orders"."fulfillment"='cancelled' AND "orders"."payment"='paid')))
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"order_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"source" "source" NOT NULL,
	CONSTRAINT "refunds_order_id_unique" UNIQUE("order_id"),
	CONSTRAINT "refunds_request_id_unique" UNIQUE("request_id"),
	CONSTRAINT "positive_refund" CHECK ("refunds"."amount_cents">0)
);
--> statement-breakpoint
CREATE TABLE "support_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"customer_id" uuid NOT NULL,
	"message" text NOT NULL,
	"selected_order_id" uuid,
	"confirmed_action" "action",
	"confirmed_amount_cents" integer,
	"confirmed_at" timestamp with time zone,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"status" "disposition" DEFAULT 'received' NOT NULL,
	"outcome" jsonb,
	CONSTRAINT "support_requests_customer_id_idempotency_key_unique" UNIQUE("customer_id","idempotency_key"),
	CONSTRAINT "support_requests_id_customer_id_unique" UNIQUE("id","customer_id"),
	CONSTRAINT "confirmation" CHECK (CASE WHEN "support_requests"."confirmed_action" IS NULL THEN "support_requests"."confirmed_at" IS NULL AND "support_requests"."confirmed_amount_cents" IS NULL ELSE "support_requests"."selected_order_id" IS NOT NULL AND "support_requests"."confirmed_at" IS NOT NULL AND CASE WHEN "support_requests"."confirmed_action"='refund' THEN coalesce("support_requests"."confirmed_amount_cents",0)>0 ELSE "support_requests"."confirmed_amount_cents" IS NULL END END)
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_id" uuid NOT NULL,
	"model" text NOT NULL,
	"provider" text NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"status" "progress" DEFAULT 'running' NOT NULL,
	"failure_code" text,
	"recommendation" jsonb,
	CONSTRAINT "agent_runs_request_id_id_unique" UNIQUE("request_id","id"),
	CONSTRAINT "run_end" CHECK (("agent_runs"."status"='running')=("agent_runs"."ended_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_request_id_support_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."support_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_request_id_run_id_agent_runs_request_id_id_fk" FOREIGN KEY ("request_id","run_id") REFERENCES "public"."agent_runs"("request_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_request_id_customer_id_support_requests_id_customer_id_fk" FOREIGN KEY ("request_id","customer_id") REFERENCES "public"."support_requests"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_order_id_customer_id_orders_id_customer_id_fk" FOREIGN KEY ("order_id","customer_id") REFERENCES "public"."orders"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_request_id_customer_id_support_requests_id_customer_id_fk" FOREIGN KEY ("request_id","customer_id") REFERENCES "public"."support_requests"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_customer_id_orders_id_customer_id_fk" FOREIGN KEY ("order_id","customer_id") REFERENCES "public"."orders"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_selected_order_id_customer_id_orders_id_customer_id_fk" FOREIGN KEY ("selected_order_id","customer_id") REFERENCES "public"."orders"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_request_id_support_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."support_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_history" ON "audit_logs" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE INDEX "queue" ON "support_requests" USING btree ("status","created_at","id");
--> statement-breakpoint
CREATE FUNCTION guard_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pending' OR
     (to_jsonb(NEW) - ARRAY['status','reviewer','decided_at','note'])
       IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','reviewer','decided_at','note'])
  THEN RAISE EXCEPTION 'Immutable proposal or terminal decision'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER immutable_proposal BEFORE UPDATE ON escalations
FOR EACH ROW EXECUTE FUNCTION guard_proposal();
