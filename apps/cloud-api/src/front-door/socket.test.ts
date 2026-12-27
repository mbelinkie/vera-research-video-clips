import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RollingLimit } from "../usage-limits.ts";
import { acceptWebSocket } from "./socket-fixture.ts";
import {
  editPacer,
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
async function relay(pace?: () => number) {
  const tickets = new Set(["one", "two"]);
  const seen: Record<string, unknown>[] = [];
  const sides: ReturnType<typeof acceptWebSocket>[] = [];
  const browsers: Duplex[] = [];
  let stored: (data: Buffer) => void = () => undefined;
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
      else {
        stored(data);
        side.send(data);
      }
    });
    sides.push(side);
  });
  const port = await listen(authoring);
  const onEdit = vi.fn();
  const door = createServer();
  door.on("upgrade", (request, socket, head) => {
    browsers.push(socket);
    joined.push(
      joinLiveConnection({
        request,
        socket,
        head,
        port,
        path: "/live",
        headers: { host: "authoring", "x-handover": "signed" },
        onEdit,
        ...(pace && { pace }),
      }),
    );
  });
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
  return {
    open,
    joined,
    seen,
    sides,
    onEdit,
    authoring,
    pongs: () => pongs,
    browsers,
    onStored: (next: typeof stored) => void (stored = next),
  };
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
      const pacer = editPacer(onEdit);
      const passed: Buffer[] = [];
      pacer.on("data", (chunk: Buffer) => passed.push(chunk));
      for (let at = 0; at < stream.length; at += size)
        pacer.write(stream.subarray(at, at + size));
      expect(onEdit, `chunks of ${size}`).toHaveBeenCalledTimes(2);
      expect(Buffer.concat(passed).equals(stream)).toBe(true);
    }
  });

  it("holds a flood of edits back, then delivers every one in order", async () => {
    const limit = new RollingLimit(5, 100);
    const f = await relay(() => limit.take("alice"));
    const { socket } = await f.open("one");
    const got: number[] = [];
    socket.addEventListener("message", ({ data }) =>
      got.push(Buffer.from(data as ArrayBuffer)[1]!),
    );
    const sent = Array.from({ length: 30 }, (_, i) => i);
    const started = Date.now();
    for (const n of sent) socket.send(Buffer.from([2, n]));
    await vi.waitFor(() => expect(got).toHaveLength(30), 5_000);
    expect(got).toEqual(sent);
    // Six groups of five need at least five windows. None is refused.
    expect(Date.now() - started).toBeGreaterThanOrEqual(490);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("still delivers what it holds when the browser leaves", async () => {
    let waits = 1;
    const f = await relay(() => (waits-- > 0 ? 200 : 0));
    const { socket } = await f.open("one");
    const stored: number[] = [];
    f.onStored((data) => stored.push(data[1]!));
    socket.send(Buffer.from([2, 7]));
    socket.send(Buffer.from([2, 8]));
    await vi.waitFor(() => expect(f.onEdit).toHaveBeenCalled());
    // Both have arrived and neither has been passed on.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stored).toEqual([]);
    f.browsers[0]!.destroy();
    await vi.waitFor(() => expect(stored).toEqual([7, 8]));
    await f.joined[0]!.closed;
  });

  it("keeps Authoring's heartbeat answered while edits wait", () => {
    vi.useFakeTimers();
    try {
      const pacer = editPacer(
        () => undefined,
        () => 1_000,
      );
      const passed: Buffer[] = [];
      pacer.on("data", (chunk: Buffer) => passed.push(chunk));
      const edit = Buffer.from([0x82, 0x82, 0, 0, 0, 0, 2, 7]);
      for (const byte of edit) pacer.write(Buffer.from([byte]));
      vi.advanceTimersByTime(21_000);
      // Whole pong frames only, before any byte of the edit, and not a flood.
      const pong = Buffer.from([0x8a, 0x80, 0, 0, 0, 0]);
      expect(passed.length).toBeGreaterThanOrEqual(3);
      expect(passed.length).toBeLessThanOrEqual(6);
      for (const frame of passed) expect(frame.equals(pong)).toBe(true);
      pacer.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "a continued message",
      [0x02, 0x80, 0, 0, 0, 0, 0x80, 0x82, 0, 0, 0, 0, 2, 7],
    ],
    ["a type written the long way", [0x82, 0x83, 0, 0, 0, 0, 0x82, 0, 7]],
  ])("paces an edit disguised as %s", (_name, bytes) => {
    const pace = vi.fn(() => 0);
    const pacer = editPacer(() => undefined, pace);
    pacer.resume();
    pacer.write(Buffer.from(bytes));
    expect(pace).toHaveBeenCalledTimes(1);
  });

  it("does not call a handshake answered because the browser gave up", async () => {
    let answer!: () => void;
    const authoring = createServer();
    const asked = new Promise<void>((resolve) =>
      authoring.on("upgrade", (_request, socket) => {
        answer = () => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        resolve();
      }),
    );
    const port = await listen(authoring);
    const onAnswer = vi.fn();
    const door = createServer();
    let browser!: Duplex;
    door.on("upgrade", (request, socket, head) => {
      browser = socket;
      joined.push(
        joinLiveConnection({
          request,
          socket,
          head,
          port,
          path: "/live",
          headers: {},
          onAnswer,
        }),
      );
    });
    const tab = new WebSocket(`ws://127.0.0.1:${await listen(door)}/`);
    tab.addEventListener("error", () => undefined);
    await asked;
    browser.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onAnswer).not.toHaveBeenCalled();
    answer();
    await joined[0]!.closed;
    expect(onAnswer).toHaveBeenCalled();
  });

  it("drops what it holds at once when access ends", async () => {
    const f = await relay(() => 60_000);
    const { socket, closed } = await f.open("one");
    const stored: Buffer[] = [];
    f.onStored((data) => stored.push(data));
    socket.send(Buffer.from([2, 7]));
    await vi.waitFor(() => expect(f.onEdit).toHaveBeenCalled());
    f.joined[0]!.destroy();
    await closed;
    await f.joined[0]!.closed;
    expect(stored).toEqual([]);
  });
});
