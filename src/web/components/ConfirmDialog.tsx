import type { ReactNode } from "react";
import { Dialog } from "./Dialog";

/** Confirm step for destructive / irreversible actions. The dismiss action is autofocused. */
export function ConfirmDialog({ title, children, keepLabel, confirmLabel, busyLabel, danger = false, busy, error, onKeep, onConfirm, fallbackFocus }: {
  title: string; children: ReactNode; keepLabel: string; confirmLabel: string; busyLabel: string; danger?: boolean;
  busy: boolean; error?: string; onKeep: () => void; onConfirm: () => void; fallbackFocus?: () => HTMLElement | null;
}) {
  return (
    <Dialog title={title} onClose={onKeep} busy={busy} fallbackFocus={fallbackFocus}>
      <div className="stack">{children}</div>
      {error && <p role="alert" className="notice notice-error">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn" data-autofocus disabled={busy} onClick={onKeep}>{keepLabel}</button>
        <button type="button" className={danger ? "btn btn-danger" : "btn btn-primary"} disabled={busy} aria-busy={busy || undefined} onClick={onConfirm}>
          {busy ? busyLabel : confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
