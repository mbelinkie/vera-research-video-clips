// Test helper: the smallest RFC 6455 server side, because this repository has no
// WebSocket server. The browser side in tests is Node's own WebSocket.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

export type Frame = { opcode: number; data: Buffer };

export function frame(opcode: number, data: Buffer): Buffer {
  const header =
    data.length < 126
      ? Buffer.from([0x80 | opcode, data.length])
      : data.length < 65_536
        ? Buffer.from([
            0x80 | opcode,
            126,
            data.length >> 8,
            data.length & 0xff,
          ])
        : (() => {
            const long = Buffer.alloc(10);
            long[0] = 0x80 | opcode;
            long[1] = 127;
            long.writeBigUInt64BE(BigInt(data.length), 2);
            return long;
          })();
  return Buffer.concat([header, data]);
}

export function acceptWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  onFrame: (frame: Frame) => void,
  extraHeaders = "",
) {
  const accept = createHash("sha1")
    .update(
      request.headers["sec-websocket-key"] +
        "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
    )
    .digest("base64");
  const protocol = request.headers["sec-websocket-protocol"]?.split(",")[0];
  socket.on("error", () => socket.destroy());
  socket.on("end", () => socket.end());
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ""}${extraHeaders}\r\n`,
  );
  let held = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    held = Buffer.concat([held, chunk]);
    for (;;) {
      if (held.length < 2) return;
      const short = held[1]! & 0x7f;
      const extended = short === 126 ? 2 : short === 127 ? 8 : 0;
      const start = 2 + extended + 4;
      if (held.length < start) return;
      const length =
        extended === 0
          ? short
          : extended === 2
            ? held.readUInt16BE(2)
            : Number(held.readBigUInt64BE(2));
      if (held.length < start + length) return;
      const mask = held.subarray(start - 4, start);
      const data = Buffer.from(held.subarray(start, start + length));
      for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
      const opcode = held[0]! & 0x0f;
      held = held.subarray(start + length);
      if (opcode === 8) {
        socket.end(frame(8, data));
        return;
      }
      onFrame({ opcode, data });
    }
  });
  return {
    send: (data: Buffer) => socket.write(frame(2, data)),
    ping: () => socket.write(frame(9, Buffer.alloc(0))),
    close(code: number) {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code);
      socket.write(frame(8, body));
    },
  };
}
