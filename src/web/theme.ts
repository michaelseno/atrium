import { readPref, writePref } from "./storage";

export type Theme = "light" | "dark";

/** Saved theme; light by default (the OS preference is deliberately ignored). */
export function savedTheme(): Theme {
  return readPref("atrium.theme") === "dark" ? "dark" : "light";
}

export function applyTheme(t: Theme): void {
  document.documentElement.setAttribute("data-theme", t);
  writePref("atrium.theme", t);
}
