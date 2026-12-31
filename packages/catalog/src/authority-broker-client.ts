// TL#1256: local-only bounded broker wire transport. One socket owns one
// permit from begin through terminal acknowledgment; reconnect is not replay.
import { createConnection, type Socket } from "node:net";
import type {
  CatalogAuthorityBroker,
  ExactAuthorityAction,
} from "./authority-writer.ts";

// Deleting a project names every member in one message, about 170 bytes each.
export const authorityWireMaxBytes = 2 * 1024 * 1024;
export const authorityWireDeadlineMs = 50_000;
export const authorityWireUuid =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const authorityWireRefusal = () =>
  new Error("Shared authority broker unavailable or outcome uncertain");

export function authorityFrame(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value) + "\n");
  if (bytes.length > authorityWireMaxBytes) throw authorityWireRefusal();
  return bytes;
}

// No stream/pipelining protocol: exactly one complete newline-delimited
// response per request. An unsolicited or extra frame destroys the socket.
export class AuthorityWire {
  private buffer = Buffer.alloc(0);
  private pending:
    | {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  private readonly deadline: NodeJS.Timeout;
  constructor(
    readonly socket: Socket,
    deadlineMs = authorityWireDeadlineMs,
  ) {
    this.deadline = setTimeout(() => this.destroy(), deadlineMs);
    this.deadline.unref();
    socket.on("data", (chunk) => {
      if (
        !this.pending ||
        !Buffer.isBuffer(chunk) ||
        this.buffer.length + chunk.length > authorityWireMaxBytes
      )
        return this.destroy();
      this.buffer = Buffer.concat([this.buffer, chunk]);
      const end = this.buffer.indexOf(10);
      if (end < 0) return;
      if (end !== this.buffer.length - 1) return this.destroy();
      let value: unknown;
      try {
        value = JSON.parse(this.buffer.toString("utf8", 0, end));
      } catch {
        return this.destroy();
      }
      const p = this.pending;
      this.pending = undefined;
      this.buffer = Buffer.alloc(0);
      p.resolve(value);
    });
    socket.on("error", () => this.destroy());
    socket.on("close", () => this.destroy());
  }
  destroy() {
    clearTimeout(this.deadline);
    const p = this.pending;
    this.pending = undefined;
    this.socket.destroy();
    p?.reject(authorityWireRefusal());
  }
  exchange(value: unknown): Promise<unknown> {
    if (this.pending || this.socket.destroyed)
      return Promise.reject(authorityWireRefusal());
    const frame = authorityFrame(value);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.socket.write(frame, (error) => {
        if (error) this.destroy();
      });
    });
  }
}

function exactResponse(
  value: unknown,
  expected: "prepared" | "done",
): value is { kind: string; op: string } {
  if (!value || typeof value !== "object") return false;
  const response = value as Record<string, unknown>;
  return (
    Object.keys(response).sort().join(",") === "kind,op" &&
    response.kind === expected &&
    typeof response.op === "string" &&
    authorityWireUuid.test(response.op)
  );
}

export function localAuthorityBrokerClient(
  socketPath: string,
): CatalogAuthorityBroker {
  const sessions = new Map<string, AuthorityWire>();
  const terminal = async (kind: "complete" | "failed", op: string) => {
    const wire = sessions.get(op);
    if (!wire) throw authorityWireRefusal();
    sessions.delete(op);
    try {
      const response = await wire.exchange({ kind, op });
      if (!exactResponse(response, "done") || response.op !== op)
        throw authorityWireRefusal();
    } finally {
      wire.destroy();
    }
  };
  return {
    async begin(actions: ExactAuthorityAction[]) {
      const wire = new AuthorityWire(createConnection({ path: socketPath }));
      try {
        const response = await wire.exchange({ kind: "begin", actions });
        if (!exactResponse(response, "prepared") || sessions.has(response.op))
          throw authorityWireRefusal();
        sessions.set(response.op, wire);
        wire.socket.once("close", () => {
          if (sessions.get(response.op) === wire) sessions.delete(response.op);
        });
        return response.op;
      } catch (error) {
        wire.destroy();
        throw error;
      }
    },
    complete: (op) => terminal("complete", op),
    writerFailed: (op) => terminal("failed", op),
  };
}
