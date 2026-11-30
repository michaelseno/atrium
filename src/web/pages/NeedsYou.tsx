import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router-dom";
import { NeedsYouCard } from "../components/needs/NeedsYouCard";
import { ErrorCard, isStarting, Skeleton, StartingNote } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { sortNeeds, useShell, type NeedsKind, type NeedsYouItem } from "../shell/ShellContext";

const GROUPS: { id: string; title: string; kinds: NeedsKind[] }[] = [
  { id: "approve", title: "Approve release", kinds: ["approve"] },
  { id: "decisions", title: "Decisions", kinds: ["decision"] },
  { id: "problems", title: "Problems", kinds: ["problem"] },
  { id: "refine", title: "Your turn in refinement", kinds: ["lock", "reply"] },
];

export function NeedsYou() {
  const { needsYou, decisions, tasks } = useShell();
  const loc = useLocation();
  const items = sortNeeds(needsYou.items);
  const n = items.length;
  const loaded = needsYou.loaded;

  // #d-{id} / #t-{taskId}: scroll the card into view and focus its heading (once per hash).
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const hash = loc.hash.slice(1);
    if (!hash || !loaded || handled.current === `${loc.key}${hash}`) return;
    const el = document.getElementById(hash);
    if (!el) return;
    handled.current = `${loc.key}${hash}`;
    el.scrollIntoView?.({ block: "start" });
    document.getElementById(`${hash}-h`)?.focus();
  }, [loc.hash, loc.key, loaded, items.length]);

  const failed = [decisions, tasks].find((r) => r.error && r.data === undefined);
  return (
    <>
      <header className="page-head">
        <PageTitle doc={n > 0 ? `(${n}) Needs you` : "Needs you"} id="needs-h1">Needs you</PageTitle>
        {loaded && (n > 0 ? (
          <p className="lede">{n} {n === 1 ? "item" : "items"} waiting for you. Agents keep working on everything else.</p>
        ) : (
          <p className="lede">
            Nothing needs you right now. When agents finish a task or get stuck, it shows up here.{" "}
            <Link to="/tasks">See what's running →</Link>
          </p>
        ))}
      </header>
      {!loaded ? (
        failed && isStarting(failed.error) ? <StartingNote />
          : failed?.error ? <ErrorCard thing="what needs you" error={failed.error} onRetry={needsYou.reload} />
            : <div aria-busy="true"><p role="status" className="visually-hidden">Loading Needs you…</p><Skeleton blocks={2} /></div>
      ) : (
        GROUPS.map((g) => {
          const list: NeedsYouItem[] = items.filter((i) => g.kinds.includes(i.kind));
          if (list.length === 0) return null;
          const hid = `ny-${g.id}-h`;
          return (
            <section key={g.id} className="ny-group" aria-labelledby={hid}>
              <h2 id={hid} tabIndex={-1}>{g.title} <span className="muted">({list.length})</span></h2>
              <ul className="ny-list">
                {list.map((it) => (
                  <li key={it.key}><NeedsYouCard item={it} density="full" sectionHeadingId="needs-h1" /></li>
                ))}
              </ul>
            </section>
          );
        })
      )}
    </>
  );
}
