// The live-editing connection through the front door (#287). After the gate has
// admitted the browser, the two sockets are joined byte for byte: the one-use
// ticket, every frame, every close code and all back-pressure stay end to end
// between the browser and Authoring. Nothing here decides who may connect.
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import type { Duplex } from "node:stream";

const HANDSHAKE_TIMEOUT_MS = 10_000;
/** `MESSAGE.clientUpdate` in Authoring's project-collaboration/src/protocol.ts:
 * the only client message a person causes by editing. Presence is renewed and
 * heartbeats are answered by an idle tab too, so neither counts as activity. */
const CLIENT_EDIT = 2;

export type LiveConnection = {
  /** Settles when both sides are gone. Never rejects. */
  readonly closed: Promise<void>;
  /** Drop both sides now. */
  destroy(): void;
};

/** Finds messages that submit an edit. Reads frame headers and each message's
 * first byte in place; never alters or keeps data. */
export function editObserver(onEdit: () => void): (chunk: Buffer) => void {
  // The longest header is 2 + 8 + 4 bytes, plus the first payload byte.
  const header = Buffer.alloc(15);
  let held = 0;
  let needed = 2;
  let skip = 0;
  return (chunk) => {
    let at = 0;
    while (at < chunk.length) {
      if (skip > 0) {
        const step = Math.min(skip, chunk.length - at);
        skip -= step;
        at += step;
        continue;
      }
      while (held < needed && at < chunk.length) header[held++] = chunk[at++]!;
      if (held < needed) return;
      const short = header[1]! & 0x7f;
      const extended = short === 126 ? 2 : short === 127 ? 8 : 0;
      const masked = (header[1]! & 0x80) !== 0;
      const start = 2 + extended + (masked ? 4 : 0);
      if (held < start) {
        needed = start;
        continue;
      }
      const length =
        extended === 0
          ? short
          : extended === 2
            ? header.readUInt16BE(2)
            : Number(header.readBigUInt64BE(2));
      const binary = (header[0]! & 0x0f) === 2 && length > 0;
      if (binary && held === start) {
        needed = start + 1;
        continue;
      }
      if (
        binary &&
        (header[start]! ^ (masked ? header[start - 4]! : 0)) === CLIENT_EDIT
      )
        onEdit();
      skip = length - (binary ? 1 : 0);
      held = 0;
      needed = 2;
    }
  };
}

const reasons: Record<number, string> = {
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
};

/** Refuse an upgrade with a bare status: no upstream text ever reaches the browser. */
export function refuseUpgrade(socket: Duplex, upstream: number): void {
  const status = reasons[upstream] ? upstream : 503;
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end(
    `HTTP/1.1 ${status} ${reasons[status] ?? "Service Unavailable"}\r\n` +
      "Connection: close\r\nContent-Length: 0\r\n\r\n",
    () => socket.destroy(),
  );
}

/** Open Authoring's side with exactly `headers`, then join the two sockets. */
export function joinLiveConnection(options: {
  request: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  port: number;
  path: string;
  headers: OutgoingHttpHeaders;
  /** Is this really Authoring? Asked before a byte crosses either way. */
  trusted?: (response: IncomingMessage) => boolean;
  onEdit?: () => void;
}): LiveConnection {
  const { request, socket, head } = options;
  let upstream: Duplex | undefined;
  let settle!: () => void;
  const closed = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const outgoing = httpRequest({
    host: "127.0.0.1",
    port: options.port,
    path: options.path,
    method: "GET",
    agent: false,
    headers: {
      ...options.headers,
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": request.headers["sec-websocket-key"] ?? "",
      ...(request.headers["sec-websocket-protocol"] === undefined
        ? {}
        : {
            "sec-websocket-protocol": request.headers["sec-websocket-protocol"],
          }),
      // Extensions are never offered, so frames are never compressed.
    },
  });
  const timer = setTimeout(
    () => outgoing.destroy(new Error("handshake timeout")),
    HANDSHAKE_TIMEOUT_MS,
  );
  timer.unref();
  const destroy = () => {
    outgoing.destroy();
    upstream?.destroy();
    socket.destroy();
  };
  const finished = () => {
    clearTimeout(timer);
    // `close` on one side means no more bytes can cross. Drop the other.
    if (!socket.destroyed) socket.destroy();
    if (upstream && !upstream.destroyed) upstream.destroy();
    if (!upstream) outgoing.destroy();
    settle();
  };
  socket.once("close", finished);
  socket.on("error", destroy);
  outgoing.once("error", () => {
    if (!upstream) refuseUpgrade(socket, 503);
  });
  outgoing.once("response", (response) => {
    clearTimeout(timer);
    response.resume();
    refuseUpgrade(socket, response.statusCode ?? 503);
  });
  outgoing.once("upgrade", (response, opened, first) => {
    clearTimeout(timer);
    upstream = opened;
    opened.on("error", destroy);
    // Bytes already queued for the browser, such as the close frame that says
    // why, still have to leave before its socket ends.
    opened.once("close", () => {
      if (socket.destroyed) return;
      if (socket.writable) socket.end();
      const last = setTimeout(() => socket.destroy(), 1_000);
      last.unref();
      socket.once("close", () => clearTimeout(last));
    });
    if (socket.destroyed) {
      destroy();
      return;
    }
    if (options.trusted && !options.trusted(response)) {
      opened.destroy();
      refuseUpgrade(socket, 503);
      return;
    }
    const answer = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
    ];
    for (const [name, value] of [
      ["Sec-WebSocket-Accept", response.headers["sec-websocket-accept"]],
      ["Sec-WebSocket-Protocol", response.headers["sec-websocket-protocol"]],
    ])
      if (value) answer.push(`${name}: ${value}`);
    for (const side of [socket, opened] as (Duplex & {
      setTimeout?(ms: number): void;
      setNoDelay?(on: boolean): void;
      setKeepAlive?(on: boolean, ms: number): void;
    })[]) {
      side.setTimeout?.(0);
      side.setNoDelay?.(true);
      side.setKeepAlive?.(true, 30_000);
    }
    socket.write(answer.join("\r\n") + "\r\n\r\n");
    if (first.length) socket.write(first);
    if (options.onEdit) {
      const observe = editObserver(options.onEdit);
      if (head.length) observe(head);
      socket.on("data", observe);
    }
    if (head.length) opened.write(head);
    socket.pipe(opened);
    opened.pipe(socket);
  });
  outgoing.end();
  if (socket.destroyed) finished();
  return { closed, destroy };
}
