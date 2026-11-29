import { describe, it, expect } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { Dialog } from "../../src/web/components/Dialog";

function Harness({ busy = false }: { busy?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open</button>
      {open && (
        <Dialog title="Test dialog" onClose={() => setOpen(false)} busy={busy}>
          <button type="button" data-autofocus onClick={() => setOpen(false)}>First</button>
          <input aria-label="Middle" />
          <button type="button">Last</button>
        </Dialog>
      )}
    </>
  );
}

describe("Dialog focus trap", () => {
  it("Tab from the last focusable wraps to the first; Shift+Tab from the first wraps to the last", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const first = screen.getByRole("button", { name: "First" });
    const last = screen.getByRole("button", { name: "Last" });
    // fireEvent dispatches only the keydown (what the trap handles); jsdom has no native Tab focus movement, so
    // the assertions observe exactly the trap's wrap behaviour.
    const tab = (shift = false) => fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: shift });
    expect(document.activeElement).toBe(first);
    tab(true);
    expect(document.activeElement).toBe(last);
    tab();
    expect(document.activeElement).toBe(first);
    tab(true);
    expect(document.activeElement).toBe(last);
    // Tabbing between inner elements is left to the browser (not prevented)
    const middle = screen.getByRole("textbox", { name: "Middle" });
    middle.focus();
    expect(fireEvent.keyDown(middle, { key: "Tab" })).toBe(true);
  });

  it("Esc closes and returns focus to the opener; a busy dialog ignores Esc", async () => {
    const v = render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open" });
    await userEvent.click(opener);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    v.unmount();
    render(<Harness busy />);
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
