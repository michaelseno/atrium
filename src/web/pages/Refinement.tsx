import { useState, type KeyboardEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import * as api from "../api";
import { Async } from "../components/Async";
import { Markdown } from "../components/Markdown";
import { useLive } from "../useStream";

interface Pending { key: number; text: string; at: number; sent: boolean }
let pendingKey = 0;

export function Refinement() {
  const { id = "" } = useParams();
  const nav = useNavigate();
  const res = useLive(
    async () => {
      const [detail, timeline] = await Promise.all([api.getTask(id), api.getTimeline(id)]);
      return { detail, timeline };
    },
    [id],
    { taskId: id },
  );
  const [text, setText] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [locking, setLocking] = useState(false);

  async function send() {
    const body = text.trim();
    if (!body) return;
    const p: Pending = { key: ++pendingKey, text: body, at: Date.now(), sent: false };
    setPending((l) => [...l, p]);
    setText("");
    setError(null);
    try {
      await api.sendMessage(id, body);
      setPending((l) => l.map((x) => (x.key === p.key ? { ...x, sent: true } : x)));
      res.reload();
    } catch (err) {
      setPending((l) => l.filter((x) => x.key !== p.key));
      setText(body);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function lock() {
    setLocking(true);
    setError(null);
    try {
      await api.lockTask(id);
      nav(`/tasks/${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLocking(false);
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <Async res={res}>
      {({ detail, timeline }) => {
        const { task, refinement } = detail;
        const editable = task.stage === "refining";
        const messages = timeline.flatMap((i) => (i.source === "message" ? [i.message] : []));
        // A sent bubble stays until the server transcript contains the matching owner message.
        const owner = messages.filter((m) => m.fromRole === "owner").map((m) => ({ body: m.body, at: Date.parse(m.createdAt) }));
        const shown = pending.filter((p) => !(p.sent && owner.some((m) => m.body === p.text && m.at >= p.at - 5000)));
        const last = shown.at(-1) ? "owner" : messages.at(-1)?.fromRole;
        const canLock = editable && refinement.readyToLock && !locking;
        return (
          <section aria-labelledby="refine-title">
            <h1 id="refine-title">{task.title}</h1>
            <p className="muted small">Stage: {task.stage.replace("_", " ")}{editable ? "" : " (read-only)"}</p>
            <div className="refine">
              <div className="refine-chat">
                <h2>Conversation</h2>
                {messages.length === 0 && shown.length === 0 ? (
                  <p className="muted">No messages yet. The PO agent will start shortly.</p>
                ) : (
                  <ol className="transcript" aria-label="Conversation transcript">
                    {messages.map((m) => (
                      <li key={m.id} className={`bubble from-${m.fromRole === "owner" ? "owner" : "agent"}`}>
                        <span className="who">{m.fromRole === "owner" ? "You" : m.fromRole}</span>
                        <p>{m.body}</p>
                      </li>
                    ))}
                    {shown.map((p) => (
                      <li key={`p${p.key}`} className="bubble from-owner" data-pending={p.sent ? undefined : "true"}>
                        <span className="who">You{p.sent ? "" : " (sending…)"}</span>
                        <p>{p.text}</p>
                      </li>
                    ))}
                  </ol>
                )}
                {editable && last === "owner" && <p className="muted small" role="status">Waiting for the PO agent…</p>}
                <label htmlFor="refine-msg">Message</label>
                <textarea
                  id="refine-msg" rows={4} value={text} disabled={!editable}
                  onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
                  aria-describedby="refine-hint"
                />
                <p id="refine-hint" className="small muted">Ctrl or Cmd + Enter to send.</p>
                {error && <p role="alert" className="notice notice-error">{error}</p>}
                <button type="button" className="btn btn-primary" disabled={!editable || text.trim() === ""} onClick={() => void send()}>
                  Send
                </button>
              </div>
              <aside className="refine-spec" aria-label="Spec draft panel">
                <h2>Spec draft</h2>
                {refinement.specMarkdown ? (
                  <Markdown source={refinement.specMarkdown} />
                ) : (
                  <p className="muted">No draft yet.</p>
                )}
                <button type="button" className="btn btn-primary" disabled={!canLock} onClick={() => void lock()} aria-describedby="lock-hint">
                  {locking ? "Locking…" : "Lock spec"}
                </button>
                <p id="lock-hint" className="small muted">
                  {!editable ? "This task is no longer in refinement." : refinement.readyToLock ? "The PO agent says the spec is ready." : "Enabled once the PO agent marks the spec ready."}
                </p>
              </aside>
            </div>
          </section>
        );
      }}
    </Async>
  );
}
