/**
 * GET /api/stream — Server-Sent Events of event rows appended after the client connected.
 * Each row is one `message` event: `id: <events.id>` + `data: <EventDto JSON>`. A `: ping` comment
 * every heartbeat (15 s) keeps proxies from closing idle streams. The bus subscription is removed
 * when the client disconnects or the server closes. (Host checks run in the global onRequest hook.)
 */
import type { FastifyInstance } from "fastify";
import type { ServerResponse } from "node:http";
import type { EventBus } from "../events/bus";
import type { EventRow } from "../domain/types";
import { dto } from "./dto";

export const HEARTBEAT_MS = 15_000;
/** A client that lets more than this pile up unread is dropped (it reconnects and refetches). */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

/** Write one SSE frame; destroy the stream if the client is not reading (backpressure). */
export function writeFrame(res: Pick<ServerResponse, "write" | "writableLength" | "destroy">, frame: string): void {
  if (!res.write(frame) && res.writableLength > MAX_BUFFERED_BYTES) res.destroy();
}

export function registerStream(app: FastifyInstance, bus: EventBus, heartbeatMs = HEARTBEAT_MS): void {
  const clients = new Set<ServerResponse>();

  app.get("/api/stream", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.write("retry: 3000\n\n");
    clients.add(res);

    const unsubscribe = bus.subscribe((e: EventRow) => {
      writeFrame(res, `id: ${e.id}\ndata: ${JSON.stringify(dto(e))}\n\n`);
    });
    const heartbeat = setInterval(() => writeFrame(res, ": ping\n\n"), heartbeatMs);
    heartbeat.unref();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      clients.delete(res);
    };
    req.raw.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", (err) => { req.log.warn({ err: err.message }, "sse stream error"); cleanup(); });
  });

  // Hijacked responses would keep server.close() waiting forever: end them first.
  app.addHook("preClose", (done) => {
    for (const res of [...clients]) res.end();
    done();
  });
}
