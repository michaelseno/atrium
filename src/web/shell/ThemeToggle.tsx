import { useState } from "react";
import { Icon } from "../components/icons";
import { applyTheme, savedTheme, type Theme } from "../theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => {
    const attr = document.documentElement.getAttribute("data-theme");
    return attr === "dark" || attr === "light" ? attr : savedTheme();
  });
  const dark = theme === "dark";
  return (
    <button
      type="button" className="btn" aria-pressed={dark}
      onClick={() => { const next: Theme = dark ? "light" : "dark"; applyTheme(next); setTheme(next); }}
    >
      <Icon name={dark ? "moon" : "sun"} />
      Dark theme
    </button>
  );
}
