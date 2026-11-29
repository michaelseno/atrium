import { useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "./icons";

/** Copies `text`; on failure selects the text in `target` and asks for Ctrl/Cmd+C. */
export function CopyButton({ text, target }: { text: string; target: RefObject<HTMLElement | null> }) {
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    clearTimeout(timer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setState("copied");
      timer.current = setTimeout(() => setState("idle"), 2000);
    } catch {
      const el = target.current;
      const sel = window.getSelection?.();
      if (el && sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      setState("manual");
    }
  };
  return (
    <span className="row">
      <button type="button" className="btn btn-small" onClick={() => void copy()}>
        <Icon name={state === "copied" ? "check" : "copy"} />
        {state === "copied" ? "Copied" : "Copy"}
      </button>
      <span role="status" className="small muted">
        {state === "copied" ? "Command copied." : state === "manual" ? "Press Ctrl/Cmd+C to copy." : ""}
      </span>
    </span>
  );
}
