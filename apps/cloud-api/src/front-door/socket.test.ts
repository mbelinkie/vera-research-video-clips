import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptWebSocket } from "./socket-fixture.ts";
import {
  editObserver,
  joinLiveConnection,
  type LiveConnection,
} from "./socket.ts";

const servers: Server[] = [];
const joined: LiveConnection[] = [];
const listen = async (server: Server) => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};
afterEach(async () => {
  for (const connection of joined.splice(0)) connection.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** An Authoring stand-in that consumes one-use tickets and echoes, behind the relay. */
async function relay() {
  const tickets = new Set(["one", "two"]);
  const seen: Record<string, unknown>[] = [];
  const sides: ReturnType<typeof acceptWebSocket>[] = [];
  let pongs = 0;
  const authoring = createServer();
  authoring.on("upgrade", (request, socket) => {
    seen.push(request.headers);
    const ticket =
      request.headers["sec-websocket-protocol"]?.split(", ticket.")[1];
    if (!ticket || !tickets.delete(ticket)) {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nX-Inside: detail\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret",
      );
      return;
    }
    const side = acceptWebSocket(request, socket, ({ opcode, data }) => {
      if (opcode === 10) pongs++;
      else side.send(data);
    });
    sides.push(side);
  });
  const port = await listen(authoring);
  const onEdit = vi.fn();
  const door = createServer();
  door.on("upgrade", (request, socket, head) =>
    joined.push(
      joinLiveConnection({
        request,
        socket,
        head,
        port,
        path: "/live",
        headers: { host: "authoring", "x-handover": "signed" },
        onEdit,
      }),
    ),
  );
  const url = `ws://127.0.0.1:${await listen(door)}/anything`;
  const open = async (ticket: string) => {
    const socket = new WebSocket(url, ["live", "ticket." + ticket]);
    socket.binaryType = "arraybuffer";
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", ({ code }) => resolve(code)),
    );
    const opened = await new Promise<boolean>((resolve) => {
      socket.addEventListener("open", () => resolve(true));
      socket.addEventListener("error", () => resolve(false));
    });
    return { socket, closed, opened };
  };
  return { open, joined, seen, sides, onEdit, authoring, pongs: () => pongs };
}

describe("the live connection through the front door", () => {
  it("carries messages of every length in order and never touches them", async () => {
    const f = await relay();
    const { socket, opened } = await f.open("one");
    expect(opened).toBe(true);
    expect(socket.protocol).toBe("live");
    const got: Buffer[] = [];
    socket.addEventListener("message", ({ data }) =>
      got.push(Buffer.from(data as ArrayBuffer)),
    );
    const sent = [1, 125, 126, 65_535, 65_536, 1_500_000].map((length, i) =>
      Buffer.alloc(length, i + 1),
    );
    for (const data of sent) socket.send(data);
    await vi.waitFor(() => expect(got).toHaveLength(sent.length), 5_000);
    sent.forEach((data, i) => expect(got[i]!.equals(data)).toBe(true));
    // Only the message whose first byte says "stored edit" counts as activity.
    expect(f.onEdit).toHaveBeenCalledTimes(1);
    f.sides[0]!.ping();
    await vi.waitFor(() => expect(f.pongs()).toBe(1));
    // Authoring saw only what the front door wrote.
    expect(f.seen[0]).toMatchObject({
      host: "authoring",
      "x-handover": "signed",
    });
    expect(f.seen[0]).not.toHaveProperty("sec-websocket-extensions");
    socket.close();
  });

  it("refuses a used ticket with a bare status", async () => {
    const f = await relay();
    expect((await f.open("one")).opened).toBe(true);
    const again = await f.open("one");
    expect(again.opened).toBe(false);
    await f.joined[1]!.closed;
  });

  it("closes both sides whichever side ends, with the reason intact", async () => {
    const f = await relay();
    const first = await f.open("one");
    first.socket.close(4000);
    expect(await first.closed).toBe(4000);
    await f.joined[0]!.closed;
    const second = await f.open("two");
    f.sides[1]!.close(4401);
    expect(await second.closed).toBe(4401);
    await f.joined[1]!.closed;
  });

  it("drops both sides on demand", async () => {
    const f = await relay();
    const { closed } = await f.open("one");
    f.joined[0]!.destroy();
    expect(await closed).toBe(1006);
    await f.joined[0]!.closed;
    await vi.waitFor(async () =>
      expect(
        await new Promise((resolve) =>
          f.authoring.getConnections((_error, count) => resolve(count)),
        ),
      ).toBe(0),
    );
  });

  it("answers 503 when Authoring is not there", async () => {
    const door = createServer();
    door.on("upgrade", (request, socket, head) =>
      joined.push(
        joinLiveConnection({
          request,
          socket,
          head,
          port: 1,
          path: "/live",
          headers: {},
        }),
      ),
    );
    const socket = new WebSocket(`ws://127.0.0.1:${await listen(door)}/`);
    // Node's WebSocket reports a refused handshake as `error` only.
    await new Promise((resolve) => socket.addEventListener("error", resolve));
    await joined[0]!.closed;
  });

  it("finds edits however the bytes are split", () => {
    const masked = (opcode: number, data: number[]) =>
      Buffer.from([
        0x80 | opcode,
        0x80 | data.length,
        9,
        8,
        7,
        6,
        ...data.map((byte, i) => byte ^ [9, 8, 7, 6][i % 4]!),
      ]);
    const stream = Buffer.concat([
      masked(2, [2, 1, 1]),
      masked(2, [3, 2, 2]),
      masked(10, [2]),
      masked(2, []),
      masked(1, [2]),
      masked(2, [2]),
      masked(8, [3, 232]),
    ]);
    for (const size of [1, 2, 3, 5, stream.length]) {
      const onEdit = vi.fn();
      const observe = editObserver(onEdit);
      for (let at = 0; at < stream.length; at += size)
        observe(stream.subarray(at, at + size));
      expect(onEdit, `chunks of ${size}`).toHaveBeenCalledTimes(2);
    }
  });
});
