// The live-editing connection through the front door (#287). After the gate has
// admitted the browser, the two sockets are joined byte for byte: the one-use
// ticket, every frame, every close code and all back-pressure stay end to end
// between the browser and Authoring. Nothing here decides who may connect.
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import { Transform, type Duplex } from "node:stream";

const HANDSHAKE_TIMEOUT_MS = 10_000;
/** How long edits that were held back may still follow a browser that left. */
const LAST_EDITS_MS = 30_000;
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

/** The other messages a browser sends: what it has, presence, and "ready to be
 * locked". Anything else is paced, so an edit cannot be dressed up as nothing. */
const NOT_AN_EDIT = new Set([0, 3, 9]);
/** An empty pong. Authoring drops a connection whose pong is 10 seconds late. */
const PONG = Buffer.from([0x8a, 0x80, 0, 0, 0, 0]);
const PONG_EVERY_MS = 5_000;

/**
 * Passes the browser's bytes on unchanged, and finds the messages that submit an
 * edit from frame headers and each message's first byte. While `pace` names a
 * wait, that edit and everything behind it is held here, and then in the browser:
 * it can be late, but not refused or out of order (#890). The browser's own pong
 * may be held as well, so one is sent for it meanwhile.
 */
export function editPacer(
  onEdit: () => void,
  pace: () => number = () => 0,
): Transform {
  // The longest header is 2 + 8 + 4 bytes, plus the first payload byte. It is
  // passed on whole, so a pong never lands inside another frame.
  const header = Buffer.alloc(15);
  let held = 0;
  let needed = 2;
  let skip = 0;
  let lastPong = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let at = 0;
      const passHeader = () => {
        this.push(Buffer.from(header.subarray(0, held)));
        held = 0;
        needed = 2;
      };
      const waitTurn = () => {
        const wait = pace();
        if (wait <= 0) return false;
        if (Date.now() - lastPong >= PONG_EVERY_MS) {
          lastPong = Date.now();
          this.push(PONG);
        }
        timer = setTimeout(() => {
          if (waitTurn()) return;
          passHeader();
          read();
        }, wait);
        return true;
      };
      const read = () => {
        while (at < chunk.length) {
          if (skip > 0) {
            const step = Math.min(skip, chunk.length - at);
            this.push(chunk.subarray(at, at + step));
            skip -= step;
            at += step;
            continue;
          }
          while (held < needed && at < chunk.length)
            header[held++] = chunk[at++]!;
          if (held < needed) break;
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
          const opcode = header[0]! & 0x0f;
          const binary = opcode === 2 && length > 0;
          if (binary && held === start) {
            needed = start + 1;
            continue;
          }
          const type = header[start]! ^ (masked ? header[start - 4]! : 0);
          skip = length - (binary ? 1 : 0);
          if (binary && type === CLIENT_EDIT) onEdit();
          const paced =
            (binary && !NOT_AN_EDIT.has(type)) || (opcode === 0 && length > 0);
          if (paced && waitTurn()) return;
          passHeader();
        }
        done();
      };
      read();
    },
    flush(done) {
      done(null, held ? Buffer.from(header.subarray(0, held)) : undefined);
    },
    destroy(error, done) {
      clearTimeout(timer);
      done(error);
    },
  });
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
  /** Milliseconds this person's next edit still has to wait; 0 lets it pass. */
  pace?: () => number;
  /** Authoring has answered, or never will. May be called more than once. */
  onAnswer?: () => void;
}): LiveConnection {
  const { request, socket, head } = options;
  let upstream: Duplex | undefined;
  const pacer = editPacer(options.onEdit ?? (() => undefined), options.pace);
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
    pacer.destroy();
    socket.destroy();
  };
  let answered = false;
  const heard = () => {
    answered = true;
    clearTimeout(timer);
    options.onAnswer?.();
  };
  const finished = () => {
    // Authoring goes on with a handshake whose browser has left. It is over when
    // Authoring answers or its time is up, or leaving early would start more.
    if (!answered) return;
    // `close` on one side means no more bytes can cross. Drop the other, once
    // it has the edits that were already typed.
    if (!socket.destroyed) socket.destroy();
    if (!upstream || upstream.destroyed) {
      outgoing.destroy();
      pacer.destroy();
      settle();
      return;
    }
    const side = upstream;
    const last = setTimeout(() => side.destroy(), LAST_EDITS_MS);
    last.unref();
    side.once("finish", () => side.destroy());
    side.once("close", () => {
      clearTimeout(last);
      pacer.destroy();
      settle();
    });
    if (side.writableFinished) side.destroy();
    else pacer.end();
  };
  socket.once("close", finished);
  socket.on("error", () => socket.destroy());
  outgoing.once("error", () => {
    if (upstream) return;
    heard();
    if (socket.destroyed) finished();
    else refuseUpgrade(socket, 503);
  });
  outgoing.once("response", (response) => {
    heard();
    response.resume();
    if (socket.destroyed) finished();
    else refuseUpgrade(socket, response.statusCode ?? 503);
  });
  outgoing.once("upgrade", (response, opened, first) => {
    heard();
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
      finished();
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
    if (head.length) pacer.write(head);
    socket.pipe(pacer).pipe(opened);
    opened.pipe(socket);
  });
  outgoing.end();
  return { closed, destroy };
}
