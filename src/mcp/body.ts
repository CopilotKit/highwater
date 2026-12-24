import type { IncomingMessage } from "node:http";

/** Past the cap, at most this many more bytes are read and thrown away before the connection is closed. */
export const DRAIN_MAX_BYTES = 8 * 1024 * 1024;
/** Past the cap, the rest of the body must arrive within this time, or the connection is closed. */
export const DRAIN_MAX_MS = 10_000;

/**
 * A request body as UTF-8, decoded once after the last chunk (a character may span chunks, so decoding each chunk on
 * its own would corrupt it). `max` counts bytes: past it, the promise rejects with `tooLarge()` at once and the rest of
 * the body is read and thrown away, so the caller's 413 (or not_found page) reaches a client that sends a modest
 * overage on a live connection (destroying an unfinished request destroys its socket, and the client sees a reset).
 * That drain is bounded: after DRAIN_MAX_BYTES more bytes, or DRAIN_MAX_MS, the socket is destroyed, so a client
 * cannot hold a connection and CPU by streaming a huge or endless body.
 *
 * The promise always settles. A request that is already destroyed or ended when the read starts (the client left while
 * the caller awaited something first, so its close has already fired) rejects at once, and a close before the body's
 * end rejects too, so no caller is left waiting on events that will never come.
 */
export function readUtf8Body(req: IncomingMessage, max: number, tooLarge: () => Error): Promise<string> {
  return new Promise((resolve, reject) => {
    if (req.destroyed || req.readableEnded) {
      reject(new Error("the request closed before its body was read"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    let drained = 0;
    let timer: NodeJS.Timeout | undefined;
    const cutOff = () => {
      req.off("data", onData);
      req.socket.destroy();
    };
    const onData = (chunk: unknown) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (over) {
        drained += b.length;
        if (drained > DRAIN_MAX_BYTES) cutOff();
        return;
      }
      size += b.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        drained = size - max;
        timer = setTimeout(cutOff, DRAIN_MAX_MS);
        timer.unref();
        reject(tooLarge());
        if (drained > DRAIN_MAX_BYTES) cutOff();
        return;
      }
      chunks.push(b);
    };
    req.on("data", onData);
    let ended = false;
    req.once("end", () => {
      ended = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.once("error", reject);
    req.once("close", () => {
      clearTimeout(timer);
      // A close without 'end' (even when the parser saw the whole body, its buffered bytes are dropped) never resolves.
      if (!ended) reject(new Error("the request closed before its body ended"));
    });
  });
}
