import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import * as api from "../api";
import { SentAttachments, StagedChip, formatSize, type StagedFile } from "../components/AttachmentChip";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Icon } from "../components/icons";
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

interface Pending { key: number; text: string; at: number; sent: boolean; attachments: api.AttachmentRef[] }
let pendingKey = 0;
let fileKey = 0;
const ATTACH_HINT = "Up to 5 files, 10 MB each: text, code, images, PDF";
const ACCEPT = api.ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(",");
const extOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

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
  const owner = messages.filter((m) => m.fromRole === "owner").map((m) => ({ body: m.body, at: Date.parse(m.createdAt), n: (m.attachments ?? []).length }));
  const shown = pending.filter((p) => !(p.sent && owner.some((m) => m.body === p.text && m.n === p.attachments.length && m.at >= p.at - 5000)));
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

  // Attachments: staged uploads shown as chips above the textarea.
  const [files, setFiles] = useState<StagedFile[]>([]);
  const [attachErr, setAttachErr] = useState<string | null>(null);
  const [attachNote, setAttachNote] = useState("");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const dragDepth = useRef(0);
  const removed = useRef(new Set<number>());
  const fileInput = useRef<HTMLInputElement>(null);
  const attachBtn = useRef<HTMLButtonElement>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const chipList = useRef<HTMLUListElement>(null);
  const uploading = files.some((f) => f.status === "uploading");
  const readyFiles = files.filter((f) => f.status === "ready" && f.attachment);

  // A missed drop must never navigate the browser away from the page.
  useEffect(() => {
    if (!editable) return;
    const stop = (e: globalThis.DragEvent) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); };
    window.addEventListener("dragover", stop);
    window.addEventListener("drop", stop);
    return () => { window.removeEventListener("dragover", stop); window.removeEventListener("drop", stop); };
  }, [editable]);

  function addFiles(list: File[]) {
    if (busy || list.length === 0) return;
    const problems: string[] = [];
    let count = files.filter((f) => f.status !== "error").length;
    const accepted: File[] = [];
    for (const f of list) {
      if (!(api.ATTACHMENT_EXTENSIONS as readonly string[]).includes(extOf(f.name))) problems.push(`${f.name}: this file type isn't supported. Use text, code, images (png, jpg, webp, gif) or PDF.`);
      else if (f.size === 0) problems.push(`${f.name}: the file is empty.`);
      else if (f.size > api.MAX_ATTACHMENT_BYTES) problems.push(`${f.name}: larger than 10 MB (${formatSize(f.size)}).`);
      else if (count >= api.MAX_ATTACHMENTS_PER_MESSAGE) problems.push(`${f.name}: a message can have at most ${api.MAX_ATTACHMENTS_PER_MESSAGE} files.`);
      else { accepted.push(f); count++; }
    }
    setAttachErr(problems.length ? problems.join(" ") : null);
    setAttachNote(accepted.length ? `Uploading ${accepted.length} ${accepted.length === 1 ? "file" : "files"}…` : "");
    for (const f of accepted) {
      const key = ++fileKey;
      setFiles((l) => [...l, { key, name: f.name, size: f.size, status: "uploading" }]);
      api.uploadAttachment(id, f).then(
        (att) => {
          if (removed.current.has(key)) { removed.current.delete(key); void api.deleteAttachment(id, att.id).catch(() => {}); return; }
          setFiles((l) => l.map((x) => (x.key === key ? { ...x, status: "ready", attachment: att } : x)));
          setAttachNote(`${f.name} attached.`);
        },
        (err) => {
          if (removed.current.delete(key)) return;
          const m = err instanceof api.ApiError && err.status === 503 ? "Atrium is still starting. Remove this file and try again in a few seconds." : errText(err);
          setFiles((l) => l.map((x) => (x.key === key ? { ...x, status: "error", error: m } : x)));
          setAttachNote("");
        },
      );
    }
  }
  async function removeFile(key: number) {
    const f = files.find((x) => x.key === key);
    if (!f) return;
    const idx = files.indexOf(f);
    const focusAfter = () => queueMicrotask(() => {
      const btns = chipList.current?.querySelectorAll<HTMLButtonElement>(".att-remove");
      const target = btns && btns.length > 0 ? btns[Math.min(idx, btns.length - 1)] : textArea.current;
      (target ?? textArea.current)?.focus();
    });
    if (f.status === "ready" && f.attachment) {
      try { await api.deleteAttachment(id, f.attachment.id); }
      catch (err) { setAttachErr(`Couldn't remove ${f.name}: ${errText(err)}`); return; }
    } else if (f.status === "uploading") removed.current.add(key);
    setFiles((l) => l.filter((x) => x.key !== key));
    setAttachErr(null);
    setAttachNote(`${f.name} removed.`);
    focusAfter();
  }
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const dnd = !editable ? {} : {
    onDragEnter: (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth.current++; if (!busy) setDragging(true); },
    onDragOver: (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = busy ? "none" : "copy"; },
    onDragLeave: (e: DragEvent) => { if (!hasFiles(e)) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false); },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      addFiles(Array.from(e.dataTransfer.files));
    },
  };

  // One message in flight at a time: a fast double Ctrl/Cmd+Enter must post once.
  const sending = useRef(false);
  async function send() {
    const body = text.trim();
    const ids = readyFiles.map((f) => f.attachment!.id);
    if ((!body && ids.length === 0) || body.length > MAX_TEXT || uploading || sending.current) return;
    sending.current = true;
    setBusy(true);
    const sentFiles = files;
    const refs: api.AttachmentRef[] = readyFiles.map((f) => { const { createdAt: _c, ...ref } = f.attachment!; return ref; });
    const p: Pending = { key: ++pendingKey, text: body, at: Date.now(), sent: false, attachments: refs };
    nearBottom.current = true;
    setPending((l) => [...l, p]);
    setText("");
    setFiles((l) => l.filter((f) => f.status === "error"));
    setError(null);
    setAttachErr(null);
    try {
      await (ids.length ? api.sendMessage(id, body, ids) : api.sendMessage(id, body));
      setPending((l) => l.map((x) => (x.key === p.key ? { ...x, sent: true } : x)));
      reload();
    } catch (err) {
      setPending((l) => l.filter((x) => x.key !== p.key));
      setText(body);
      setFiles(sentFiles);
      setError(err instanceof api.ApiError && err.status === 503 ? "Atrium is still starting — your message is kept." : `Couldn't send: ${errText(err)}`);
    } finally {
      sending.current = false;
      setBusy(false);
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
                  {mine ? (m.body ? <p className="owner-text">{m.body}</p> : null) : <Markdown source={m.body} baseLevel={3} />}
                  <SentAttachments items={m.attachments ?? []} />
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
                {p.text && <p className="owner-text">{p.text}</p>}
                <SentAttachments items={p.attachments} />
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
        <div className={`composer${dragging ? " dragging" : ""}`} data-dragging={dragging || undefined} {...dnd}>
          {dragging && <div className="drop-hint" aria-hidden="true"><Icon name="paperclip" size={18} />Drop files to attach</div>}
          {narrow && ready && (
            <div className="notice notice-done">
              <span className="notice-text">The spec is ready to lock.</span>
              {lockButton}
            </div>
          )}
          <label htmlFor="refine-msg" className="visually-hidden">Reply to the product owner</label>
          {files.length > 0 && (
            <ul className="att-list" aria-label="Files to attach" ref={chipList}>
              {files.map((f) => <StagedChip key={f.key} file={f} onRemove={(k) => void removeFile(k)} disabled={busy} />)}
            </ul>
          )}
          <div className="composer-row">
            <textarea
              id="refine-msg" ref={textArea} value={text} placeholder="Answer questions or add details…"
              rows={Math.min(8, Math.max(2, text.split("\n").length))}
              aria-describedby={`refine-hint${error ? " refine-err" : ""}`} aria-invalid={tooLong || undefined}
              onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
            />
            <div className="composer-actions">
              <input ref={fileInput} type="file" multiple accept={ACCEPT} className="visually-hidden" tabIndex={-1} aria-hidden="true" data-testid="attach-input"
                onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ""; attachBtn.current?.focus(); }} />
              <button type="button" ref={attachBtn} className="btn btn-lg" disabled={busy} aria-describedby="attach-hint" onClick={() => fileInput.current?.click()}>
                <Icon name="paperclip" size={16} />Attach
              </button>
              <button type="button" className="btn btn-primary btn-lg" disabled={busy || uploading || (text.trim() === "" && readyFiles.length === 0) || tooLong} onClick={() => void send()}>
                Send
              </button>
            </div>
          </div>
          <p id="refine-hint" className="small muted">Ctrl or Cmd + Enter to send.</p>
          <p id="attach-hint" className="small muted">{ATTACH_HINT}. You can also drop files here.</p>
          <p role="status" className="visually-hidden" data-testid="attach-status">{attachNote}</p>
          {attachErr && <p role="alert" className="notice notice-error att-alert">{attachErr}</p>}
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
