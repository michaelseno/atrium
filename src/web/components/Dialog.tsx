import { useEffect, useId, useRef, type ReactNode } from "react";

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * Focusable elements in document order. Browsers return querySelectorAll results in document order, but some DOM
 * implementations (jsdom's selector engine) group them by selector, which would make the trap wrap to the wrong end.
 */
export function inDocumentOrder<T extends Element>(list: NodeListOf<T>): T[] {
  return Array.from(list).sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

/**
 * Modal dialog: focus moves in (to `[data-autofocus]`, always the safe action), Tab is trapped, Esc closes, focus
 * returns to the opener — or, if the opener is gone, to `fallbackFocus()`. While `busy`, Esc and backdrop clicks
 * are ignored.
 */
export function Dialog({ title, onClose, children, busy = false, fallbackFocus, describedBy }: {
  title: string; onClose: () => void; children: ReactNode; busy?: boolean;
  fallbackFocus?: () => HTMLElement | null; describedBy?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const fallback = useRef(fallbackFocus);
  fallback.current = fallbackFocus;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const node = ref.current!;
    (node.querySelector<HTMLElement>("[data-autofocus]") ?? node.querySelector<HTMLElement>(FOCUSABLE) ?? node).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!busyRef.current) close.current();
        return;
      }
      if (e.key !== "Tab") return;
      const els = inDocumentOrder(node.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (els.length === 0) { e.preventDefault(); return; }
      const first = els[0]!;
      const last = els[els.length - 1]!;
      const active = document.activeElement;
      if (!node.contains(active)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (opener && opener.isConnected && opener !== document.body) opener.focus();
      else fallback.current?.()?.focus();
    };
  }, []);

  return (
    <div className="dialog-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busyRef.current) onClose(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={describedBy} tabIndex={-1}
        className="dialog" aria-busy={busy || undefined}>
        <h2 id={titleId}>{title}</h2>
        {children}
      </div>
    </div>
  );
}
