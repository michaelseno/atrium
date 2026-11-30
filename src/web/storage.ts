// localStorage access for the few per-browser preferences the UI keeps. Every access is wrapped: a private window
// or blocked storage must never break the page (defaults are used instead). Never store idea text, messages or the
// control token here.

export type StorageKey = "atrium.theme" | "atrium.lastProject" | "atrium.tasks.project" | "atrium.timeline.system";

export function readPref(key: StorageKey): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: StorageKey, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the preference just isn't remembered */
  }
}
