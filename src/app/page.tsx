"use client";
import { useState } from "react";
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ChevronDown, FlaskConical, Inbox, Layers2 } from "lucide-react";
import { api, ApiError, labels, type Persona } from "@/components/client";
import { Review } from "@/components/review";
import { Simulator } from "@/components/simulator";
export default function Home() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: "always" },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <Workspace />
    </QueryClientProvider>
  );
}
function Workspace() {
  const cache = useQueryClient();
  const [target, setTarget] = useState<string>();
  const [busy, setBusy] = useState(false);
  const session = useQuery({
    queryKey: ["session"],
    queryFn: async () => {
      try {
        return await api<{ persona: Persona }>("session");
      } catch (e) {
        if (e instanceof ApiError && e.status === 401)
          return api<{ persona: Persona }>("session", undefined, {
            persona: "reviewer-1",
          });
        throw e;
      }
    },
  });
  const change = useMutation({
    mutationFn: (persona: Persona) =>
      api<{ persona: Persona }>("session", undefined, { persona }),
    onSuccess: async (data) => {
      await cache.cancelQueries();
      cache.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
      cache.setQueryData(["session"], data);
    },
  });
  const person = session.data?.persona;
  const sim = person?.startsWith("customer");
  function go(next: Persona, id?: string) {
    if (busy || change.isPending) return;
    setTarget(id);
    if (next !== person) change.mutate(next);
  }
  if (session.isLoading) return <p className="empty">Opening Resolve…</p>;
  if (session.isError)
    return <button onClick={() => session.refetch()}>Retry connection</button>;
  return (
    <>
      <header className="bar">
        <div className="wrap top">
          <div className="brand">
            <span>
              <Layers2 size={22} strokeWidth={2.5} />
            </span>
            Resolve
          </div>
          <nav>
            <button
              className={!sim ? "active" : ""}
              disabled={busy || change.isPending}
              onClick={() => go(sim || !person ? "reviewer-1" : person)}
            >
              <Inbox />
              Review queue
            </button>
            <button
              className={sim ? "active" : ""}
              disabled={busy || change.isPending}
              onClick={() => go(sim && person ? person : "customer-a")}
            >
              <FlaskConical />
              Simulator
            </button>
          </nav>
          {person && (
            <label className="identity">
              <b>
                {sim ? "C" : "R"}
                {person.at(-1)?.toUpperCase()}
              </b>
              {labels[person]}
              <ChevronDown />
              <select
                aria-label="Demo identity"
                value={person}
                disabled={busy || change.isPending}
                onChange={(e) => go(e.target.value as Persona)}
              >
                {Object.entries(labels).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </header>
      <main className="wrap">
        {change.isError && (
          <p role="alert">
            Session switch failed. Check the configured app origin and retry.
          </p>
        )}
        {!person ? (
          <p>Opening review queue…</p>
        ) : change.isPending ? (
          <p className="empty">Switching session…</p>
        ) : sim ? (
          <Simulator
            key={person}
            person={person}
            busy={busy}
            setBusy={setBusy}
            inspect={(id) => go("reviewer-1", id)}
          />
        ) : (
          <Review
            key={person + target}
            person={person}
            target={target}
            setBusy={setBusy}
            simulate={() => go("customer-a")}
          />
        )}
      </main>
    </>
  );
}
