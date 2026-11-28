import { describe, it, expect } from "vitest";
import { detectLimit, nextBackoff } from "../../src/server/runners/limits";

describe("detectLimit", () => {
  const now = new Date(2026, 10, 28, 10, 0, 0); // local 10:00

  it("parses epoch suffix", () => {
    const r = detectLimit("Claude AI usage limit reached|1900000000", now);
    expect(r.hit).toBe(true);
    expect(r.resetAt?.getTime()).toBe(1900000000 * 1000);
  });

  it("parses 'resets 3pm' as next local occurrence", () => {
    const r = detectLimit("Usage limit reached, resets 3pm", now);
    expect(r.hit).toBe(true);
    expect(r.resetAt).toEqual(new Date(2026, 10, 28, 15, 0, 0));
  });

  it("rolls to tomorrow when time already passed", () => {
    const r = detectLimit("usage limit reached. Resets 9am", now);
    expect(r.resetAt).toEqual(new Date(2026, 10, 29, 9, 0, 0));
  });

  it("parses 'resets at 15:00'", () => {
    const r = detectLimit("5-hour limit reached - resets at 15:00", now);
    expect(r.resetAt).toEqual(new Date(2026, 10, 28, 15, 0, 0));
  });

  it("handles 12am/12pm", () => {
    expect(detectLimit("limit reached resets 12am", now).resetAt).toEqual(new Date(2026, 10, 29, 0, 0, 0));
    expect(detectLimit("limit reached resets 12pm", now).resetAt).toEqual(new Date(2026, 10, 28, 12, 0, 0));
  });

  it("backs off when reset time unknown", () => {
    const r = detectLimit("You've hit your usage limit.", now);
    expect(r).toEqual({ hit: true, resetAt: null });
    expect([0, 1, 2, 3, 4].map(nextBackoff)).toEqual([15, 30, 60, 120, 120]);
    expect(nextBackoff(10)).toBe(120);
  });

  it("parses epoch already in ms", () => {
    const r = detectLimit("usage limit reached|1900000000000", now);
    expect(r.resetAt?.getTime()).toBe(1900000000000);
  });

  it("'resets 3pm' at 4pm now -> tomorrow", () => {
    const r = detectLimit("usage limit reached, resets 3pm", new Date(2026, 10, 28, 16, 0, 0));
    expect(r.resetAt).toEqual(new Date(2026, 10, 29, 15, 0, 0));
  });

  it("not a limit", () => {
    expect(detectLimit("all good", now)).toEqual({ hit: false, resetAt: null });
  });
});
