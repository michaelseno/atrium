import { describe, it, expect, vi, afterEach } from "vitest";
import * as api from "../../src/web/api";

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const call = (f: ReturnType<typeof vi.fn>, i = 0) => f.mock.calls[i] as unknown as [string, RequestInit];

describe("token accounting api client (design §8)", () => {
  it("getUsageSummary / getUsageTrend are plain GETs with days and groupBy in the query; defaults 7 / model", async () => {
    const summary = { days: 30, window: {}, allTime: {}, byRole: [], byWeek: [] };
    const trend = { days: 30, groupBy: "role", keys: [], series: [] };
    const f = vi.fn(async (url: string) => json(200, url.startsWith("/api/usage/summary") ? summary : trend));
    vi.stubGlobal("fetch", f);
    expect(await api.getUsageSummary(30)).toEqual(summary);
    expect(await api.getUsageTrend(30, "role")).toEqual(trend);
    await api.getUsageSummary();
    await api.getUsageTrend();
    expect(call(f, 0)[0]).toBe("/api/usage/summary?days=30");
    expect(call(f, 0)[1]).toMatchObject({ method: "GET", headers: {}, body: undefined });
    expect(call(f, 1)[0]).toBe("/api/usage/trend?days=30&groupBy=role");
    expect(call(f, 2)[0]).toBe("/api/usage/summary?days=7");
    expect(call(f, 3)[0]).toBe("/api/usage/trend?days=7&groupBy=model");
  });

  it("getTaskUsage encodes the id; 404 and 400 reject with ApiError", async () => {
    const body = { taskId: "t 1", total: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }, runs: [] };
    const f = vi.fn(async () => json(200, body));
    vi.stubGlobal("fetch", f);
    expect(await api.getTaskUsage("t 1")).toEqual(body);
    expect(call(f, 0)[0]).toBe("/api/tasks/t%201/usage");
    expect(call(f, 0)[1].method).toBe("GET");

    vi.stubGlobal("fetch", vi.fn(async () => json(404, { error: "task not found" })));
    await expect(api.getTaskUsage("nope")).rejects.toMatchObject({ status: 404, message: "task not found" });
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { error: "invalid query" })));
    const e = await api.getUsageTrend(7, "model").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(api.ApiError);
    expect(e).toMatchObject({ status: 400 });
  });
});
