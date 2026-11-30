import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import * as api from "../api";
import { useLive, useStreamStatus, type Live } from "../useStream";
import { asEscalation } from "../needs";

export type OpenDecision = api.Decision & { taskTitle: string };
export type NeedsKind = "approve" | "decision" | "problem" | "lock" | "reply";

export interface NeedsYouItem {
  /** DOM anchor id: `d-{decisionId}` or `t-{taskId}`. */
  key: string;
  kind: NeedsKind;
  taskId: string;
  taskTitle: string;
  /** Short title of what is needed ("Approve release", the decision title, …). */
  title: string;
  createdAt: string;
  decision?: OpenDecision;
  task?: api.Task;
  /** reply/lock: the PO's latest message. */
  lastMessage?: api.Message;
}

export const KIND_LABEL: Record<NeedsKind, string> = {
  approve: "approve release", decision: "decision", problem: "problem", lock: "ready to lock", reply: "your turn in refinement",
};
const KIND_RANK: Record<NeedsKind, number> = { approve: 0, problem: 1, decision: 2, lock: 3, reply: 4 };

export interface Banner { text: string; path: string }

export interface ShellData {
  activity: Live<api.AgentActivity>;
  runners: Live<api.Runner[]>;
  tasks: Live<api.Task[]>;
  projects: Live<api.Project[]>;
  decisions: Live<OpenDecision[]>;
  needsYou: {
    items: NeedsYouItem[];
    /** False until decisions, tasks and refinement timelines have all arrived. */
    loaded: boolean;
    error: boolean;
    byTask: Map<string, NeedsYouItem>;
    reload: () => void;
  };
  streamDropped: boolean;
  announce: (message: string) => void;
  banner: Banner | null;
  /** Show a success banner (role=status) on `path` (default: the current page); cleared on the next navigation. */
  notify: (text: string, path?: string) => void;
  dismissBanner: () => void;
  /** Set on every route change; the page h1 consumes it and takes focus. */
  focusPending: MutableRefObject<boolean>;
}

const Ctx = createContext<ShellData | null>(null);

export function useShell(): ShellData {
  const v = useContext(Ctx);
  if (!v) throw new Error("useShell must be used inside <ShellProvider>");
  return v;
}

const DEBOUNCE = { debounceMs: 500 };
const ANNOUNCE_GAP_MS = 10_000;

/** Build the needs-you list (spec §7.2) from open decisions, tasks and the timelines of refining tasks. */
export function buildNeedsYou(
  decisions: OpenDecision[], tasks: api.Task[], timelines: Record<string, api.TimelineItem[]>,
): NeedsYouItem[] {
  const out: NeedsYouItem[] = [];
  for (const d of decisions) {
    if (d.status !== "open") continue;
    const base = { key: `d-${d.id}`, taskId: d.taskId, taskTitle: d.taskTitle || d.taskId, createdAt: d.createdAt, decision: d };
    if (d.kind === "final_approval") { out.push({ ...base, kind: "approve", title: "Approve release" }); continue; }
    const card = asEscalation(d.card);
    out.push({ ...base, kind: card.options.some((o) => o.action) ? "problem" : "decision", title: card.title });
  }
  for (const t of tasks) {
    if (t.stage !== "refining") continue;
    const messages = (timelines[t.id] ?? []).flatMap((i) => (i.source === "message" ? [i.message] : []));
    const lastPo = [...messages].reverse().find((m) => m.fromRole !== "owner");
    const base = { key: `t-${t.id}`, taskId: t.id, taskTitle: t.title, task: t, lastMessage: lastPo };
    if (t.readyToLock === 1) {
      out.push({ ...base, kind: "lock", title: "Lock the spec", createdAt: lastPo?.createdAt ?? t.updatedAt });
    } else {
      const last = messages.at(-1);
      if (last && last.fromRole !== "owner") out.push({ ...base, kind: "reply", title: "Reply to the product owner", createdAt: last.createdAt });
    }
  }
  return out;
}

function useAnnouncer(): [string, (m: string) => void] {
  const [text, setText] = useState("");
  const last = useRef(0);
  const queue = useRef<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    timer.current = undefined;
    if (queue.current.length === 0) return;
    const msg = queue.current.join(" ");
    queue.current = [];
    last.current = Date.now();
    setText(msg);
  }, []);
  const announce = useCallback((m: string) => {
    queue.current.push(m);
    if (timer.current) return;
    const wait = last.current + ANNOUNCE_GAP_MS - Date.now();
    if (wait <= 0) flush();
    else timer.current = setTimeout(flush, wait);
  }, [flush]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [text, announce];
}

export function ShellProvider({ children }: { children: ReactNode }) {
  const activity = useLive(api.getActivity, [], DEBOUNCE);
  const runners = useLive(api.listRunners, [], DEBOUNCE);
  const tasks = useLive(api.listTasks, [], DEBOUNCE);
  const projects = useLive(api.listProjects, [], DEBOUNCE);
  const decisions = useLive(api.listOpenDecisions as () => Promise<OpenDecision[]>, [], DEBOUNCE);
  const streamDropped = useStreamStatus();

  // Timelines of refining tasks (cap 10, most recently updated) decide "your turn" items.
  const refiningIds = useMemo(
    () => (tasks.data ?? []).filter((t) => t.stage === "refining")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10).map((t) => t.id),
    [tasks.data],
  );
  const refKey = refiningIds.join(",");
  const timelines = useLive(async () => {
    const res = await Promise.allSettled(refiningIds.map((id) => api.getTimeline(id)));
    const out: Record<string, api.TimelineItem[]> = {};
    res.forEach((r, i) => { if (r.status === "fulfilled" && Array.isArray(r.value)) out[refiningIds[i]!] = r.value; });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refKey], DEBOUNCE);

  // Keep the last timelines while the refining set changes (stale data stays on screen; no flicker).
  const lastTimelines = useRef<Record<string, api.TimelineItem[]> | undefined>(undefined);
  if (timelines.data !== undefined) lastTimelines.current = timelines.data;
  const timelineData = timelines.data ?? lastTimelines.current;
  const items = useMemo(
    () => buildNeedsYou(decisions.data ?? [], tasks.data ?? [], timelineData ?? {}),
    [decisions.data, tasks.data, timelineData],
  );
  const loaded = decisions.data !== undefined && tasks.data !== undefined && timelineData !== undefined;
  const byTask = useMemo(() => {
    const m = new Map<string, NeedsYouItem>();
    for (const it of items) {
      const cur = m.get(it.taskId);
      if (!cur || KIND_RANK[it.kind] < KIND_RANK[cur.kind]) m.set(it.taskId, it);
    }
    return m;
  }, [items]);
  const reloadNeeds = useCallback(() => {
    decisions.reload();
    tasks.reload();
    timelines.reload();
  }, [decisions.reload, tasks.reload, timelines.reload]);

  // Live announcements (owner-relevant only, coalesced).
  const [announcement, announce] = useAnnouncer();
  const seenItems = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const keys = new Set(items.map((i) => `${i.kind}:${i.key}`));
    if (seenItems.current) {
      for (const it of items) {
        if (!seenItems.current.has(`${it.kind}:${it.key}`)) announce(`${it.taskTitle} needs you: ${KIND_LABEL[it.kind]}.`);
      }
    }
    seenItems.current = keys;
  }, [items, loaded, announce]);
  const seenStages = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    if (!tasks.data) return;
    const prev = seenStages.current;
    if (prev) {
      for (const t of tasks.data) {
        const before = prev.get(t.id);
        if (before === undefined || before === t.stage) continue;
        if (t.stage === "pr_opened") announce(`${t.title}: pull request opened.`);
        else if (t.stage === "cancelled") announce(`${t.title} was cancelled.`);
      }
    }
    seenStages.current = new Map(tasks.data.map((t) => [t.id, t.stage]));
  }, [tasks.data, announce]);
  const wasDropped = useRef(false);
  useEffect(() => {
    if (streamDropped) announce("Live updates paused — reconnecting.");
    else if (wasDropped.current) announce("Live updates restored.");
    wasDropped.current = streamDropped;
  }, [streamDropped, announce]);

  // Banners and route-change focus.
  const loc = useLocation();
  const pathRef = useRef(loc.pathname);
  pathRef.current = loc.pathname;
  const [banner, setBanner] = useState<Banner | null>(null);
  const notify = useCallback((text: string, path?: string) => setBanner({ text, path: path ?? pathRef.current }), []);
  const dismissBanner = useCallback(() => setBanner(null), []);
  useEffect(() => {
    setBanner((b) => (b && b.path !== loc.pathname ? null : b));
  }, [loc.pathname]);
  const focusPending = useRef(false);
  const lastPath = useRef<string | null>(null);
  if (lastPath.current !== loc.pathname) {
    if (lastPath.current !== null) focusPending.current = true;
    lastPath.current = loc.pathname;
  }

  const value: ShellData = {
    activity, runners, tasks, projects, decisions,
    needsYou: { items, loaded, error: !!decisions.error && !decisions.data, byTask, reload: reloadNeeds },
    streamDropped, announce, banner, notify, dismissBanner, focusPending,
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      <div aria-live="polite" aria-atomic="true" className="visually-hidden" data-testid="announcer">{announcement}</div>
    </Ctx.Provider>
  );
}

const GROUP_RANK: Record<NeedsKind, number> = { approve: 0, decision: 1, problem: 2, lock: 3, reply: 3 };

/** Needs-you display order: Approve release, Decisions, Problems, Your turn in refinement; oldest first within. */
export function sortNeeds(items: NeedsYouItem[]): NeedsYouItem[] {
  return [...items].sort((a, b) => GROUP_RANK[a.kind] - GROUP_RANK[b.kind] || a.createdAt.localeCompare(b.createdAt));
}
