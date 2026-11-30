import { useRef, useState } from "react";
import * as api from "../api";
import { CLI_REGISTER } from "../format";
import { useShell } from "../shell/ShellContext";
import { CopyButton } from "./CopyButton";

/** CLI registration help: the exact command, Copy, and what `<path>` / `--test` mean. */
export function RegisterHelp() {
  const pre = useRef<HTMLPreElement>(null);
  return (
    <div className="stack">
      <pre ref={pre}><code>{CLI_REGISTER}</code></pre>
      <CopyButton text={CLI_REGISTER} target={pre} />
      <p className="small muted">
        <code>&lt;path&gt;</code> is the folder of the git repository; <code>--test</code> is the command that runs its tests
        (for example <code>npm test</code>).
      </p>
    </div>
  );
}

/** Shown instead of the idea form when no project is registered. */
export function ConnectProjectCard({ headingLevel = 2 }: { headingLevel?: 2 | 3 }) {
  const { projects } = useShell();
  const [checking, setChecking] = useState(false);
  const [still, setStill] = useState(false);
  const H = headingLevel === 2 ? "h2" : "h3";
  const check = async () => {
    setChecking(true);
    setStill(false);
    const list = await api.listProjects().catch(() => [] as api.Project[]);
    projects.reload();
    setChecking(false);
    if (!list || list.length === 0) setStill(true);
  };
  return (
    <section className="card" aria-labelledby="connect-h">
      <H id="connect-h">Connect a project first</H>
      <p>Atrium works on git repositories you register from the terminal. Run this in the Atrium folder, then come back:</p>
      <RegisterHelp />
      <div className="row">
        <button type="button" className="btn" disabled={checking} aria-busy={checking || undefined} onClick={() => void check()}>
          {checking ? "Checking…" : "Check again"}
        </button>
        <span role="status" className="small muted">{still ? "Still no projects found." : ""}</span>
      </div>
    </section>
  );
}
