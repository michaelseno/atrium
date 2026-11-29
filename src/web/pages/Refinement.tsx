import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import * as api from "../api";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Markdown } from "../components/Markdown";
import { NowLine } from "../components/NowLine";
import { PageState, Skeleton } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { RoleAvatar } from "../components/RoleAvatar";
import { StatusGlyph, StatusPill } from "../components/StatusPill";
import { StepProgress } from "../components/StepProgress";
import { formatClock, MAX_TEXT, waitReasonText } from "../format";
import { errText, useAction } from "../needs";
import { nowLine } from "../nowline";
import { roleName } from "../roles";
import { useShell } from "../shell/ShellContext";
import { NARROW, useMediaQuery } from "../useMediaQuery";
import { useNow } from "../useNow";
import { useLive } from "../useStream";

interface Pending { key: number; text: string; at: number; sent: boolean }
let pendingKey = 0;

export function NotFoundTask() {
  return (
    <div className="card card-dashed">
      <PageTitle doc="Task not found">Task not found</PageTitle>
      <p>This task doesn't exist or was removed.</p>
      <p><Link to="/tasks">All tasks</Link></p>
    </div>
  );
}

export function Refinement() {
  const { id = "" } = useParams();
  const res = useLive(
    async () => {
      const [detail, timeline] = await Promise.all([api.getTask(id), api.getTimeline(id)]);
      return { detail, timeline };
    },
    [id],
    { taskId: id },
  );
  return (
    <PageState res={res} thing="this task" skeleton={<Skeleton blocks={2} lines={2} />} notFound={<NotFoundTask />}>
      {({ detail, timeline }) => <RefinementView detail={detail} timeline={timeline} reload={res.reload} />}
    </PageState>
  );
}

function RefinementView({ detail, timeline, reload }: { detail: api.TaskDetail; timeline: api.TimelineItem[]; reload: () => void }) {
  const { task, refinement } = detail;
  const id = task.id;
  const nav = useNavigate();
  const shell = useShell();
  const now = useNow();
  const narrow = useMediaQuery(NARROW);
  const [text, setText] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"chat" | "spec">("chat");
  const [confirmLock, setConfirmLock] = useState(false);
  const lock = useAction();

  const editable = task.stage === "refining";
  const ready = editable && refinement.readyToLock;
  const messages = timeline.flatMap((i) => (i.source === "message" ? [i.message] : []));
  // A sent bubble stays until the server transcript contains the matching owner message.
  const owner = messages.filter((m) => m.fromRole === "owner").map((m) => ({ body: m.body, at: Date.parse(m.createdAt) }));
  const shown = pending.filter((p) => !(p.sent && owner.some((m) => m.body === p.text && m.at >= p.at - 5000)));
  const lastFrom = shown.length > 0 ? "owner" : messages.at(-1)?.fromRole;
  const po = shell.activity.data?.roles.find((r) => r.role === "po" && r.taskId === id);
  const project = shell.projects.data?.find((p) => p.id === task.projectId);
  const item = shell.needsYou.byTask.get(id);
  const subLabel = !editable ? "" : refinement.readyToLock ? "ready to lock" : lastFrom && lastFrom !== "owner" ? "your turn" : "";

  // Announce new product-owner replies while this page is open.
  const poCount = messages.filter((m) => m.fromRole !== "owner").length;
  const seenPo = useRef(poCount);
  useEffect(() => {
    if (poCount > seenPo.current) shell.announce("Product owner replied.");
    seenPo.current = poCount;
  }, [poCount, shell]);

  // Auto-scroll only when the reader is already near the bottom; otherwise offer a jump button.
  const list = useRef<HTMLOListElement>(null);
  const nearBottom = useRef(true);
  const [newBelow, setNewBelow] = useState(false);
  const total = messages.length + shown.length;
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (nearBottom.current) { el.scrollTop = el.scrollHeight; setNewBelow(false); }
    else setNewBelow(true);
  }, [total]);
  const onScroll = () => {
    const el = list.current;
    if (!el) return;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
    if (nearBottom.current) setNewBelow(false);
  };

  // One message in flight at a time: a fast double Ctrl/Cmd+Enter must post once.
  const sending = useRef(false);
  async function send() {
    const body = text.trim();
    if (!body || body.length > MAX_TEXT || sending.current) return;
    sending.current = true;
    const p: Pending = { key: ++pendingKey, text: body, at: Date.now(), sent: false };
    nearBottom.current = true;
    setPending((l) => [...l, p]);
    setText("");
    setError(null);
    try {
      await api.sendMessage(id, body);
      setPending((l) => l.map((x) => (x.key === p.key ? { ...x, sent: true } : x)));
      reload();
    } catch (err) {
      setPending((l) => l.filter((x) => x.key !== p.key));
      setText(body);
      setError(err instanceof api.ApiError && err.status === 503 ? "Atrium is still starting — your message is kept." : `Couldn't send: ${errText(err)}`);
    } finally {
      sending.current = false;
    }
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    }
  };
  const doLock = async () => {
    if (await lock.run(() => api.lockTask(id))) {
      setConfirmLock(false);
      shell.notify("Spec locked. The architect is planning subtasks — nothing needed from you.", `/tasks/${id}`);
      shell.needsYou.reload();
      nav(`/tasks/${id}`);
    }
  };

  const typing = !editable ? null
    : po?.state === "working" ? <><span className="st-working" style={{ background: "none", display: "inline-flex" }}><StatusGlyph status="working" size={10} /></span>Product owner is writing…</>
      : po?.state === "queued" ? <>Product owner is up next…</>
        : po?.state === "waiting" ? <>Product owner is paused: {waitReasonText(po.reason)}{po.notBefore ? ` until ${formatClock(po.notBefore)}` : ""}.</>
          : lastFrom === "owner" ? <>Message sent. The product owner will reply shortly.</>
            : null;

  const tooLong = text.trim().length > MAX_TEXT;
  // Tabs keyboard model: Left/Right move between the two tabs, Home → first, End → last.
  const tabKeys = (e: KeyboardEvent<HTMLButtonElement>) => {
    const order = ["chat", "spec"] as const;
    const cur = order.indexOf(tab);
    const next = e.key === "Home" ? 0 : e.key === "End" ? order.length - 1
      : e.key === "ArrowRight" ? (cur + 1) % order.length : e.key === "ArrowLeft" ? (cur + order.length - 1) % order.length : -1;
    if (next < 0) return;
    e.preventDefault();
    setTab(order[next]!);
    document.getElementById(`tab-${order[next]}`)?.focus();
  };
  const lockButton = (
    <button type="button" className="btn btn-primary" onClick={() => setConfirmLock(true)}>Lock spec…</button>
  );

  const chat = (
    <section className="chat" aria-labelledby="chat-h">
      <h2 id="chat-h" className="visually-hidden">Conversation</h2>
      {messages.length === 0 && shown.length === 0 ? (
        <p className="muted" style={{ padding: 16 }}>
          The product owner is reading your idea and will reply here shortly. Nothing needed from you yet.
        </p>
      ) : (
        <ol className="transcript" aria-label="Conversation" ref={list} onScroll={onScroll} tabIndex={0}>
          {messages.map((m) => {
            const mine = m.fromRole === "owner";
            return (
              <li key={m.id} className={`bubble-row ${mine ? "from-owner" : "from-agent"}`}>
                <RoleAvatar role={m.fromRole || "po"} />
                <div className="bubble">
                  <span className="who">{mine ? "You" : roleName(m.fromRole)}</span>
                  {mine ? <p className="owner-text">{m.body}</p> : <Markdown source={m.body} baseLevel={3} />}
                  <time dateTime={m.createdAt}>{formatClock(m.createdAt)}</time>
                </div>
              </li>
            );
          })}
          {shown.map((p) => (
            <li key={`p${p.key}`} className="bubble-row from-owner" data-pending={p.sent ? undefined : "true"}>
              <RoleAvatar role="owner" />
              <div className="bubble">
                <span className="who">You{p.sent ? "" : " · sending…"}</span>
                <p className="owner-text">{p.text}</p>
                <span className="small muted">{p.sent ? "sent" : "sending…"}</span>
              </div>
            </li>
          ))}
        </ol>
      )}
      {newBelow && (
        <button type="button" className="btn btn-small new-msg" onClick={() => {
          const el = list.current;
          if (el) el.scrollTop = el.scrollHeight;
          nearBottom.current = true;
          setNewBelow(false);
        }}>New message ↓</button>
      )}
      <p role="status" className="typing">{typing}</p>
      {editable ? (
        <div className="composer">
          {narrow && ready && (
            <div className="notice notice-done">
              <span className="notice-text">The spec is ready to lock.</span>
              {lockButton}
            </div>
          )}
          <label htmlFor="refine-msg" className="visually-hidden">Reply to the product owner</label>
          <div className="composer-row">
            <textarea
              id="refine-msg" value={text} placeholder="Answer questions or add details…"
              rows={Math.min(8, Math.max(2, text.split("\n").length))}
              aria-describedby={`refine-hint${error ? " refine-err" : ""}`} aria-invalid={tooLong || undefined}
              onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
            />
            <button type="button" className="btn btn-primary btn-lg" disabled={text.trim() === "" || tooLong} onClick={() => void send()}>
              Send
            </button>
          </div>
          <p id="refine-hint" className="small muted">Ctrl or Cmd + Enter to send.</p>
          {tooLong && <p className="field-error">Messages can be up to 20,000 characters.</p>}
          {error && <p id="refine-err" role="alert" className="notice notice-error">{error}</p>}
        </div>
      ) : (
        <div className="composer">
          <p>This spec was locked. <Link to={`/tasks/${id}`}>Follow progress →</Link></p>
        </div>
      )}
    </section>
  );

  const spec = (
    <aside className="spec-panel" aria-labelledby="spec-h">
      <div className="spec-head">
        <h2 id="spec-h">Spec draft</h2>
        {refinement.readyToLock ? <StatusPill status="done" label="Ready to lock" /> : <StatusPill status="idle" label="Draft — still refining" />}
      </div>
      {ready && (
        <div className="notice notice-done spec-ready">
          <p className="notice-text">
            The product owner thinks the spec is complete. Read it, then lock it to start the build. You can keep chatting if something is missing.
          </p>
          {lockButton}
        </div>
      )}
      <div className="spec-body" tabIndex={0} aria-label="Spec draft text">
        {refinement.specMarkdown ? <Markdown source={refinement.specMarkdown} /> : (
          <p className="muted">No draft yet. The product owner writes it here as you talk.</p>
        )}
      </div>
      {editable && !refinement.readyToLock && (
        <div className="spec-foot">
          <button type="button" className="btn btn-primary" disabled aria-describedby="lock-hint">Lock spec…</button>
          <p id="lock-hint" className="small muted">Available once the product owner marks the spec ready.</p>
        </div>
      )}
    </aside>
  );

  return (
    <>
      <header className="page-head">
        <p className="crumbs"><Link to="/">← Home</Link></p>
        <PageTitle doc={task.title} className="wrap-any">{task.title}</PageTitle>
        <p className="detail-meta"><span>{project?.name ?? "Unknown project"}</span><span aria-hidden="true">·</span><span>Refine step</span></p>
      </header>
      <StepProgress stage={task.stage} size="lg" needsYou={!!item} subLabel={subLabel} />
      <NowLine now={nowLine({ task, item, activity: shell.activity.data, activityFailed: !!shell.activity.error && !shell.activity.data, now })} />
      {narrow ? (
        <div className="stack">
          <div role="tablist" aria-label="Refinement" className="tabs">
            <button type="button" role="tab" id="tab-chat" className="tab" aria-selected={tab === "chat"} aria-controls="panel-chat"
              tabIndex={tab === "chat" ? 0 : -1} onClick={() => setTab("chat")}
              onKeyDown={tabKeys}>
              Chat
            </button>
            <button type="button" role="tab" id="tab-spec" className="tab" aria-selected={tab === "spec"} aria-controls="panel-spec"
              tabIndex={tab === "spec" ? 0 : -1} onClick={() => setTab("spec")}
              onKeyDown={tabKeys}>
              Spec draft
              {refinement.readyToLock && <span className="st-done pill"><StatusGlyph status="done" size={10} />Ready</span>}
            </button>
          </div>
          <div role="tabpanel" id="panel-chat" aria-labelledby="tab-chat" hidden={tab !== "chat"}>{chat}</div>
          <div role="tabpanel" id="panel-spec" aria-labelledby="tab-spec" hidden={tab !== "spec"}>{spec}</div>
        </div>
      ) : (
        <div className="refine">{chat}{spec}</div>
      )}
      {confirmLock && (
        <ConfirmDialog
          title="Lock the spec and start the build?" keepLabel="Keep refining" confirmLabel="Lock and start" busyLabel="Locking…"
          busy={lock.busy} error={lock.error !== undefined ? `Couldn't lock: ${errText(lock.error)}` : undefined}
          onKeep={() => { setConfirmLock(false); lock.clearError(); }} onConfirm={() => void doLock()}
        >
          <p>
            The architect will plan the work and the agents will build and test it. The spec can't be edited after this.
            You'll hear from Atrium only if the agents get stuck, and when the result is ready for your approval.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
