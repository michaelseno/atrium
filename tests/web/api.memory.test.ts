import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

const meta = document.createElement("meta");
meta.name = "atrium-token";
meta.content = "tok-456";
document.head.appendChild(meta);

let api: typeof import("../../src/web/api");
beforeAll(async () => { api = await import("../../src/web/api"); });
afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const call = (f: ReturnType<typeof vi.fn>, i = 0) => f.mock.calls[i] as unknown as [string, RequestInit];

describe("project memory + GitHub api client", () => {
  it("getProjectMemory / getGitHubContext are plain GETs (no token, no body), ids encoded", async () => {
    const mem = { exists: false, content: "", etag: "empty", sizeBytes: 0, updatedAt: null, externallyModified: false, entryCount: 0, pendingEntries: 0, path: "/d/projects/P/memory.md" };
    const f = vi.fn(async (url: string) => json(200, url.endsWith("/memory") ? mem : { status: "none", fetchedAt: null, reason: "no GitHub remote", openIssueCount: 0, openPrCount: 0, countsCapped: false, issues: [], prs: [] }));
    vi.stubGlobal("fetch", f);
    expect(await api.getProjectMemory("P 1")).toEqual(mem);
    expect((await api.getGitHubContext("P1")).status).toBe("none");
    expect(call(f, 0)[0]).toBe("/api/projects/P%201/memory");
    expect(call(f, 0)[1]).toMatchObject({ method: "GET", headers: {}, body: undefined });
    expect(call(f, 1)[0]).toBe("/api/projects/P1/github");
  });

  it("saveProjectMemory PUTs {content, baseEtag} with the token; init and refresh POST with the token", async () => {
    const f = vi.fn(async () => json(200, { etag: "e2", updatedAt: "t" }));
    vi.stubGlobal("fetch", f);
    expect(await api.saveProjectMemory("P1", "# m\n", "e1")).toEqual({ etag: "e2", updatedAt: "t" });
    expect(call(f, 0)[0]).toBe("/api/projects/P1/memory");
    expect(call(f, 0)[1].method).toBe("PUT");
    expect(call(f, 0)[1].headers).toEqual({ "X-Atrium-Token": "tok-456", "Content-Type": "application/json" });
    expect(JSON.parse(call(f, 0)[1].body as string)).toEqual({ content: "# m\n", baseEtag: "e1" });
    await api.initProjectMemory("P1");
    await api.refreshGitHubContext("P1");
    expect(call(f, 1)).toEqual(["/api/projects/P1/memory/init", expect.objectContaining({ method: "POST", headers: { "X-Atrium-Token": "tok-456", "Content-Type": "application/json" } })]);
    expect(call(f, 2)[0]).toBe("/api/projects/P1/github/refresh");
    expect(call(f, 2)[1].headers).toMatchObject({ "X-Atrium-Token": "tok-456" });
  });

  it("409 conflict exposes the current memory; 413 surfaces the message; 429 exposes retryAfterSec", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(409, { error: "memory changed", current: { content: "theirs", etag: "e9" } })));
    const e409 = await api.saveProjectMemory("P1", "mine", "e1").catch((e: unknown) => e);
    expect(e409).toBeInstanceOf(api.ApiError);
    expect(e409).toMatchObject({ status: 409, message: "memory changed" });
    expect(api.memoryConflictOf(e409)).toEqual({ content: "theirs", etag: "e9" });
    expect(api.retryAfterOf(e409)).toBeNull();

    vi.stubGlobal("fetch", vi.fn(async () => json(413, { error: "memory is larger than 256 KiB" })));
    await expect(api.saveProjectMemory("P1", "x", "e")).rejects.toMatchObject({ status: 413, message: "memory is larger than 256 KiB" });

    vi.stubGlobal("fetch", vi.fn(async () => json(429, { error: "GitHub was refreshed moments ago; try again shortly", retryAfterSec: 12 })));
    const e429 = await api.refreshGitHubContext("P1").catch((e: unknown) => e);
    expect(api.retryAfterOf(e429)).toBe(12);
    expect(api.memoryConflictOf(e429)).toBeNull();
    expect(api.memoryConflictOf(new Error("x"))).toBeNull();
    expect(api.MAX_MEMORY_BYTES).toBe(262144);
    expect(api.EMPTY_MEMORY_ETAG).toBe("empty");
  });

  it("acknowledgeProjectMemory POSTs {etag} with the token; 409 exposes the newer content", async () => {
    const f = vi.fn(async () => json(200, { etag: "e5" }));
    vi.stubGlobal("fetch", f);
    expect(await api.acknowledgeProjectMemory("P 1", "e5")).toEqual({ etag: "e5" });
    expect(call(f, 0)[0]).toBe("/api/projects/P%201/memory/ack");
    expect(call(f, 0)[1]).toMatchObject({ method: "POST", headers: { "X-Atrium-Token": "tok-456", "Content-Type": "application/json" } });
    expect(JSON.parse(call(f, 0)[1].body as string)).toEqual({ etag: "e5" });
    vi.stubGlobal("fetch", vi.fn(async () => json(409, { error: "memory changed", current: { content: "newer", etag: "e6" } })));
    const e = await api.acknowledgeProjectMemory("P1", "e5").catch((x: unknown) => x);
    expect(api.memoryConflictOf(e)).toEqual({ content: "newer", etag: "e6" });
  });
});

