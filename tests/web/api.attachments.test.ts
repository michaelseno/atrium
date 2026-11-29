import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

const meta = document.createElement("meta");
meta.name = "atrium-token";
meta.content = "tok-123";
document.head.appendChild(meta);

let api: typeof import("../../src/web/api");
beforeAll(async () => { api = await import("../../src/web/api"); });
afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("attachment api client", () => {
  it("uploadAttachment posts raw bytes with the token header and the encoded name", async () => {
    const f = vi.fn(async () => json(201, { attachment: { id: "A", name: "my file.md", kind: "text", mime: "text/plain; charset=utf-8", sizeBytes: 2, createdAt: "t" } }));
    vi.stubGlobal("fetch", f);
    const file = new File(["hi"], "my file.md", { type: "text/markdown" });
    const a = await api.uploadAttachment("T1", file);
    expect(a.id).toBe("A");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/tasks/T1/attachments?name=my%20file.md");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(file);
    expect(init.headers).toEqual({ "X-Atrium-Token": "tok-123", "Content-Type": "application/octet-stream" });
  });

  it("uploadAttachment surfaces the server message as ApiError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(415, { error: "a.png is not a valid PNG image" })));
    await expect(api.uploadAttachment("T1", new File(["x"], "a.png"))).rejects.toMatchObject({ status: 415, message: "a.png is not a valid PNG image" });
  });

  it("deleteAttachment sends DELETE with the token and no JSON content type; tolerates 204", async () => {
    const f = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", f);
    await api.deleteAttachment("T1", "A1");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/tasks/T1/attachments/A1");
    expect(init.method).toBe("DELETE");
    expect(init.headers).toEqual({ "X-Atrium-Token": "tok-123" });
  });

  it("sendMessage includes attachmentIds only when given", async () => {
    const f = vi.fn(async () => json(200, { ok: true }));
    vi.stubGlobal("fetch", f);
    await api.sendMessage("T1", "hi");
    await api.sendMessage("T1", "", ["A1", "A2"]);
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ text: "hi" });
    expect(JSON.parse((f.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ text: "", attachmentIds: ["A1", "A2"] });
    expect(api.attachmentUrl("A 1")).toBe("/api/attachments/A%201/content");
  });
});
