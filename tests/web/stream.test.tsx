import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";

class FakeES {
  static instances: FakeES[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeES.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

import { useLive, useStreamStatus } from "../../src/web/useStream";

function Probe({ load, taskId }: { load: () => Promise<number>; taskId?: string }) {
  const { data } = useLive(load, [], taskId ? { taskId } : undefined);
  return <p>value:{data ?? "none"}</p>;
}

beforeEach(() => {
  FakeES.instances = [];
  vi.stubGlobal("EventSource", FakeES);
});

describe("useStream / useLive", () => {
  it("uses a single EventSource, refetches on a matching event and refetches everything on reconnect", async () => {
    let n = 0;
    const load = vi.fn(async () => ++n);
    const other = vi.fn(async () => 100);
    render(<><Probe load={load} taskId="t1" /><Probe load={other} /></>);
    await screen.findByText("value:1");
    expect(FakeES.instances).toHaveLength(1);
    expect(FakeES.instances[0]!.url).toBe("/api/stream");
    const es = FakeES.instances[0]!;
    act(() => es.onopen?.());

    // event for another task: filtered probe ignores it, unfiltered refetches
    act(() => es.onmessage?.({ data: JSON.stringify({ id: 1, taskId: "t2", type: "x" }) }));
    await waitFor(() => expect(other).toHaveBeenCalledTimes(2));
    expect(load).toHaveBeenCalledTimes(1);

    act(() => es.onmessage?.({ data: JSON.stringify({ id: 2, taskId: "t1", type: "x" }) }));
    await screen.findByText("value:2");

    // drop and reconnect: everything refetches
    act(() => es.onerror?.());
    act(() => es.onopen?.());
    await screen.findByText("value:3");
    expect(other).toHaveBeenCalledTimes(4);
  });

  it("closes the EventSource when the last subscriber unmounts", async () => {
    const { unmount } = render(<Probe load={async () => 1} />);
    await screen.findByText("value:1");
    unmount();
    expect(FakeES.instances[0]!.closed).toBe(true);
  });

  it("debounces stream-triggered refetches when debounceMs is set", async () => {
    let n = 0;
    const load = vi.fn(async () => ++n);
    function Deb() {
      const { data } = useLive(load, [], { debounceMs: 50 });
      return <p>deb:{data ?? "none"}</p>;
    }
    render(<Deb />);
    await screen.findByText("deb:1");
    const es = FakeES.instances[0]!;
    act(() => {
      for (let i = 0; i < 5; i++) es.onmessage?.({ data: JSON.stringify({ id: i, taskId: null, type: "x" }) });
    });
    await screen.findByText("deb:2");
    await new Promise((r) => setTimeout(r, 120));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("useStreamStatus reports drops and reopen", async () => {
    function S() {
      const dropped = useStreamStatus();
      useLive(async () => 1, []);
      return <p>dropped:{String(dropped)}</p>;
    }
    render(<S />);
    await screen.findByText("dropped:false");
    const es = FakeES.instances[0]!;
    act(() => es.onerror?.());
    await screen.findByText("dropped:true");
    act(() => es.onopen?.());
    await screen.findByText("dropped:false");
  });
});
