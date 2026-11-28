import { describe, it, expect } from "vitest";
import { openDb } from "../../src/server/db/connection";
import { EventBus } from "../../src/server/events/bus";

describe("EventBus", () => {
  it("delivers appended events in order", () => {
    const bus = new EventBus(openDb(":memory:"));
    const seen: number[] = [];
    const off = bus.subscribe((e) => seen.push(e.id));
    bus.append(null, "a", {});
    bus.append(null, "b", { x: 1 });
    const last = bus.append(null, "c", {});
    expect(seen).toHaveLength(3);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(last.type).toBe("c");
    off();
    bus.append(null, "d", {});
    expect(seen).toHaveLength(3);
  });

  it("a throwing subscriber does not block others or the append", () => {
    const bus = new EventBus(openDb(":memory:"));
    let n = 0;
    bus.subscribe(() => { throw new Error("boom"); });
    bus.subscribe(() => { n++; });
    expect(() => bus.append(null, "a", {})).not.toThrow();
    expect(n).toBe(1);
  });
});
