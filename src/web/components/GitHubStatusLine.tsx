import { useCallback, useEffect, useRef, useState } from "react";
import { getGitHubContext, refreshGitHubContext, retryAfterOf } from "../api";
import type { GitHubContext } from "../api";
import { agoText, formatFull } from "../format";

const plural = (n: number, one: string, many: string, capped: boolean) => `${n}${capped ? "+" : ""} ${n === 1 && !capped ? one : many}`;
const safeUrl = (u: string) => /^https:\/\//i.test(u);

function Ext({ href, children }: { href: string; children: string }) {
  return safeUrl(href) ? <a href={href} target="_blank" rel="noopener noreferrer">{children}<span className="visually-hidden"> (opens in a new tab)</span></a> : <span>{children}</span>;
}

/** "GitHub: N open issues, M open PRs · updated X ago" with a rate-limit aware Refresh and an optional list. */
export function GitHubStatusLine({ projectId }: { projectId: string }) {
  const [ctx, setCtx] = useState<GitHubContext | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    let cancelled = false;
    setCtx(null); setLoadErr(false);
    void (async () => {
      try {
        const c = await getGitHubContext(projectId);
        if (!cancelled) { if (c) setCtx(c); else setLoadErr(true); }
      } catch { if (!cancelled) setLoadErr(true); }
    })();
    return () => { cancelled = true; alive.current = false; };
  }, [projectId]);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => Math.max(0, w - 1)), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const refresh = useCallback(async () => {
    setBusy(true); setNote("");
    try {
      const c = await refreshGitHubContext(projectId);
      if (!alive.current) return;
      setCtx(c); setLoadErr(false);
      setNote(c.status === "ok" ? "GitHub status refreshed." : "GitHub status could not be refreshed.");
    } catch (e) {
      if (!alive.current) return;
      const s = retryAfterOf(e);
      if (s !== null) { const n = Math.max(1, Math.ceil(s)); setWait(n); setNote(`Refreshed a moment ago. You can refresh again in ${n} seconds.`); }
      else setNote("Couldn't refresh GitHub status. Try again.");
    } finally { if (alive.current) setBusy(false); }
  }, [projectId]);

  if (ctx?.status === "none") return null;
  if (!ctx && !loadErr) return <p className="small muted gh-line" aria-busy="true">GitHub: loading…</p>;

  let text: string;
  if (loadErr || !ctx) text = "GitHub: status unavailable";
  else if (ctx.status === "unavailable") text = ctx.fetchedAt === null || ctx.reason === "not fetched yet" ? "GitHub: not fetched yet" : `GitHub: unavailable${ctx.reason ? ` (${ctx.reason})` : ""}`;
  else {
    const counts = `${plural(ctx.openIssueCount, "open issue", "open issues", ctx.countsCapped)}, ${plural(ctx.openPrCount, "open PR", "open PRs", ctx.countsCapped)}`;
    text = `GitHub: ${counts}${ctx.fetchedAt ? ` · updated ${agoText(ctx.fetchedAt)}` : ""}`;
  }
  const stale = ctx?.status === "stale";
  const hasItems = !!ctx && (ctx.status === "ok" || ctx.status === "stale") && (ctx.issues.length > 0 || ctx.prs.length > 0);
  const listId = `gh-list-${projectId}`;

  return (
    <div className="gh-status">
      <div className="row gh-line">
        <span className="small" title={ctx?.fetchedAt ? formatFull(ctx.fetchedAt) : undefined}>{text}</span>
        {stale && <span className="pill gh-stale">Stale{ctx?.reason ? `: ${ctx.reason}` : ""}</span>}
        {hasItems && (
          <button type="button" className="btn btn-small gh-touch" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
            {open ? "Hide list" : "Show issues and PRs"}
          </button>
        )}
        <button type="button" className="btn btn-small gh-touch" onClick={() => void refresh()} disabled={busy || wait > 0} aria-busy={busy}>
          {busy ? "Refreshing…" : wait > 0 ? `Refresh (${wait}s)` : "Refresh"}
        </button>
      </div>
      <p className="small muted gh-note" role="status">{note}</p>
      {open && hasItems && ctx && (
        <div id={listId} className="gh-list">
          <h3 className="gh-h">Open issues</h3>
          {ctx.issues.length === 0 ? <p className="small muted">None.</p> : (
            <ul>{ctx.issues.map((i) => <li key={i.number}><Ext href={i.url}>{`#${i.number} ${i.title}`}</Ext></li>)}</ul>
          )}
          <h3 className="gh-h">Open pull requests</h3>
          {ctx.prs.length === 0 ? <p className="small muted">None.</p> : (
            <ul>{ctx.prs.map((p) => <li key={p.number}><Ext href={p.url}>{`#${p.number} ${p.title}`}</Ext>{p.isDraft ? " (draft)" : ""}</li>)}</ul>
          )}
          {ctx.countsCapped && <p className="small muted">Showing the most recent items only.</p>}
        </div>
      )}
    </div>
  );
}
