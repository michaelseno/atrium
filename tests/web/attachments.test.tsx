import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { defaults, detail, msg, renderApp, task } from "./helpers";

const staged = (id: string, name: string, kind: api.AttachmentKind = "text", sizeBytes = 10): api.StagedAttachment =>
  ({ id, name, kind, mime: "text/plain", sizeBytes, createdAt: "2026-11-29T10:00:00Z" });
const file = (name: string, size = 10, type = "text/plain") => {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: size });
  return f;
};
const composer = () => screen.getByLabelText("Reply to the product owner") as HTMLTextAreaElement;
const input = () => screen.getByTestId("attach-input") as HTMLInputElement;
const sendBtn = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
const box = () => composer().closest(".composer")!;
const drop = (files: File[]) => fireEvent.drop(box(), { dataTransfer: { files, types: ["Files"] } });

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  defaults();
  vi.mocked(api.listTasks).mockResolvedValue([task({ stage: "refining" })]);
  vi.mocked(api.getTimeline).mockResolvedValue([msg("m1", "po", "Hello", "2026-11-28T10:01:00Z")]);
  vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "refining", branch: null }, { refinement: { specMarkdown: "# x", readyToLock: false } }));
  vi.mocked(api.sendMessage).mockResolvedValue({ ok: true });
  vi.mocked(api.deleteAttachment).mockResolvedValue(undefined);
});
const open = async () => { renderApp("/tasks/t1/refine"); await screen.findByLabelText("Reply to the product owner"); };

describe("attach: picking and dropping", () => {
  it("Attach button is a keyboard-operable button that opens the hidden input and describes limits", async () => {
    await open();
    const btn = screen.getByRole("button", { name: "Attach" });
    expect(btn.getAttribute("aria-describedby")).toBe("attach-hint");
    expect(document.getElementById("attach-hint")!.textContent).toMatch(/Up to 5 files, 10 MB each/);
    expect(input().accept).toContain(".png");
    const click = vi.spyOn(input(), "click");
    btn.focus();
    await userEvent.keyboard("{Enter}");
    expect(click).toHaveBeenCalled();
  });

  it("picking a file uploads it and shows a ready chip; focus returns to Attach", async () => {
    vi.mocked(api.uploadAttachment).mockResolvedValue(staged("a1", "notes.md"));
    await open();
    fireEvent.change(input(), { target: { files: [file("notes.md")] } });
    expect(api.uploadAttachment).toHaveBeenCalledWith("t1", expect.objectContaining({ name: "notes.md" }));
    const chips = await screen.findByRole("list", { name: "Files to attach" });
    await waitFor(() => expect(within(chips).getByText(/Ready/)).toBeTruthy());
    expect(within(chips).getByText("notes.md")).toBeTruthy();
    expect(screen.getByTestId("attach-status").textContent).toBe("notes.md attached.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Attach" }));
  });

  it("drag-over shows the drop state and drop uploads", async () => {
    vi.mocked(api.uploadAttachment).mockResolvedValue(staged("a1", "a.txt"));
    await open();
    fireEvent.dragEnter(box(), { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    drop([file("a.txt")]);
    expect(screen.queryByText("Drop files to attach")).toBeNull();
    await waitFor(() => expect(api.uploadAttachment).toHaveBeenCalledTimes(1));
  });

  it("ignores non-file drags", async () => {
    await open();
    fireEvent.dragEnter(box(), { dataTransfer: { types: ["text/plain"] } });
    expect(screen.queryByText("Drop files to attach")).toBeNull();
  });

  it("shows the drop state until the last leave (no flicker)", async () => {
    await open();
    const dt = { types: ["Files"] };
    fireEvent.dragEnter(box(), { dataTransfer: dt });
    fireEvent.dragEnter(composer(), { dataTransfer: dt });
    fireEvent.dragLeave(composer(), { dataTransfer: dt });
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    fireEvent.dragLeave(box(), { dataTransfer: dt });
    expect(screen.queryByText("Drop files to attach")).toBeNull();
  });
});

describe("attach: client-side rejection", () => {
  it("rejects an unsupported type, an oversize file and an empty file without a request", async () => {
    await open();
    drop([file("run.exe"), file("big.pdf", 11 * 1024 * 1024), file("empty.txt", 0)]);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/run\.exe: this file type isn't supported/);
    expect(alert.textContent).toMatch(/big\.pdf: larger than 10 MB/);
    expect(alert.textContent).toMatch(/empty\.txt: the file is empty/);
    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Files to attach" })).toBeNull();
  });

  it("rejects a 6th file", async () => {
    let n = 0;
    vi.mocked(api.uploadAttachment).mockImplementation(async (_t, f) => staged(`a${++n}`, f.name));
    await open();
    drop([1, 2, 3, 4, 5, 6].map((i) => file(`f${i}.txt`)));
    expect((await screen.findByRole("alert")).textContent).toMatch(/f6\.txt: a message can have at most 5 files/);
    expect(api.uploadAttachment).toHaveBeenCalledTimes(5);
  });
});

describe("attach: upload failure, remove", () => {
  it("shows the server message on the chip, which can be removed without a DELETE", async () => {
    vi.mocked(api.uploadAttachment).mockRejectedValue(new api.ApiError(415, "content is not valid UTF-8 text"));
    await open();
    drop([file("bad.txt")]);
    expect(await screen.findByText("content is not valid UTF-8 text")).toBeTruthy();
    expect(sendBtn().disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Remove bad.txt" }));
    expect(api.deleteAttachment).not.toHaveBeenCalled();
    expect(screen.queryByText("bad.txt")).toBeNull();
    expect(document.activeElement).toBe(composer());
  });

  it("removing a ready chip deletes the staged attachment and focuses the next chip", async () => {
    let n = 0;
    vi.mocked(api.uploadAttachment).mockImplementation(async (_t, f) => staged(`a${++n}`, f.name));
    await open();
    drop([file("one.txt"), file("two.txt")]);
    await waitFor(() => expect(screen.getAllByText(/Ready/)).toHaveLength(2));
    await userEvent.click(screen.getByRole("button", { name: "Remove one.txt" }));
    expect(api.deleteAttachment).toHaveBeenCalledWith("t1", "a1");
    await waitFor(() => expect(screen.queryByText("one.txt")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove two.txt" }));
  });

  it("keeps the chip and reports when the DELETE fails", async () => {
    vi.mocked(api.uploadAttachment).mockResolvedValue(staged("a1", "one.txt"));
    vi.mocked(api.deleteAttachment).mockRejectedValue(new api.ApiError(500, "boom"));
    await open();
    drop([file("one.txt")]);
    await screen.findByText(/Ready/);
    await userEvent.click(screen.getByRole("button", { name: "Remove one.txt" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn't remove one\.txt: boom/);
    expect(screen.getByText("one.txt")).toBeTruthy();
  });
});

describe("attach: sending", () => {
  it("disables Send while an upload is in flight", async () => {
    let done!: (a: api.StagedAttachment) => void;
    vi.mocked(api.uploadAttachment).mockReturnValue(new Promise((r) => (done = r)));
    await open();
    await userEvent.type(composer(), "see file");
    expect(sendBtn().disabled).toBe(false);
    drop([file("a.txt")]);
    await waitFor(() => expect(sendBtn().disabled).toBe(true));
    expect(screen.getByRole("list", { name: "Files to attach" }).querySelector("[aria-busy='true']")).toBeTruthy();
    done(staged("a1", "a.txt"));
    await waitFor(() => expect(sendBtn().disabled).toBe(false));
  });

  it("sends text with attachment ids and clears the chips", async () => {
    vi.mocked(api.uploadAttachment).mockResolvedValue(staged("a1", "a.txt"));
    await open();
    drop([file("a.txt")]);
    await screen.findByText(/Ready/);
    await userEvent.type(composer(), "look{Control>}{Enter}{/Control}");
    expect(api.sendMessage).toHaveBeenCalledWith("t1", "look", ["a1"]);
    await waitFor(() => expect(screen.queryByRole("list", { name: "Files to attach" })).toBeNull());
    expect(composer().value).toBe("");
  });

  it("allows an attachments-only message and its pending bubble clears when the server message arrives", async () => {
    vi.mocked(api.uploadAttachment).mockResolvedValue(staged("a1", "shot.png", "image"));
    await open();
    drop([file("shot.png", 10, "image/png")]);
    await screen.findByText(/Ready/);
    expect(sendBtn().disabled).toBe(false);
    const ownerMsg = { ...msg("m2", "owner", "", new Date(Date.now() + 1000).toISOString()) } as Extract<api.TimelineItem, { source: "message" }>;
    ownerMsg.message = { ...ownerMsg.message, attachments: [{ id: "a1", name: "shot.png", kind: "image", mime: "image/png", sizeBytes: 10 }] };
    vi.mocked(api.getTimeline).mockResolvedValue([msg("m1", "po", "Hello", "2026-11-28T10:01:00Z"), ownerMsg]);
    await userEvent.click(sendBtn());
    expect(api.sendMessage).toHaveBeenCalledWith("t1", "", ["a1"]);
    await waitFor(() => expect(document.querySelectorAll("li.from-owner")).toHaveLength(1));
    expect(document.querySelector("li.from-owner [data-pending]")).toBeNull();
    expect(document.querySelectorAll("li.from-owner")[0]!.querySelector("img")!.getAttribute("src")).toBe("/api/attachments/a1/content");
  });

  it("keeps chips and text when the send fails", async () => {
    vi.mocked(api.uploadAttachment).mockResolvedValue(staged("a1", "a.txt"));
    vi.mocked(api.sendMessage).mockRejectedValue(new api.ApiError(409, "attachment unavailable"));
    await open();
    drop([file("a.txt")]);
    await screen.findByText(/Ready/);
    await userEvent.type(composer(), "hi");
    await userEvent.click(sendBtn());
    expect((await screen.findByRole("alert")).textContent).toMatch(/attachment unavailable/);
    expect(composer().value).toBe("hi");
    expect(screen.getByText("a.txt")).toBeTruthy();
  });
});

describe("attach: timeline rendering", () => {
  it("renders image thumbnails and file chips on sent messages", async () => {
    const m = msg("m2", "owner", "here", "2026-11-28T10:02:00Z") as Extract<api.TimelineItem, { source: "message" }>;
    m.message = { ...m.message, attachments: [
      { id: "i1", name: "shot.png", kind: "image", mime: "image/png", sizeBytes: 2048 },
      { id: "t1x", name: "notes.md", kind: "text", mime: "text/markdown", sizeBytes: 300 },
      { id: "p1", name: "spec.pdf", kind: "pdf", mime: "application/pdf", sizeBytes: 5 * 1024 * 1024 },
    ] };
    vi.mocked(api.getTimeline).mockResolvedValue([m]);
    await open();
    const list = await screen.findByRole("list", { name: "Attachments" });
    const img = within(list).getByAltText("shot.png") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/api/attachments/i1/content");
    const imgLink = img.closest("a")!;
    expect(imgLink.getAttribute("target")).toBe("_blank");
    expect(imgLink.getAttribute("rel")).toBe("noopener noreferrer");
    const md = within(list).getByRole("link", { name: /notes\.md/ });
    expect(md.getAttribute("href")).toBe("/api/attachments/t1x/content");
    expect(within(list).getByRole("link", { name: /spec\.pdf/ }).hasAttribute("download")).toBe(true);
    expect(within(list).getByText("5.0 MB")).toBeTruthy();
  });
});
