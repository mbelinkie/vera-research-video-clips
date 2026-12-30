import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { isAuthoringGated } from "../../apps/cloud-api/src/front-door/gate.ts";
import { personTransport, transportHeaders } from "./stack.ts";

const editor = "123e4567-e89b-42d3-a456-426614174000";
const owner = "123e4567-e89b-42d3-a456-426614174001";
const request = (transport: "local" | "outside") =>
  ({
    headers: { host: "127.0.0.1:43111", ...transportHeaders(transport) },
    raw: { socket: { remoteAddress: "127.0.0.1" } },
  }) as unknown as FastifyRequest;

describe("synthetic front door transport (#1191)", () => {
  it("keeps the ordinary fixture local for both people", () => {
    for (const person of ["owner", "editor"] as const) {
      expect(personTransport(false, person)).toBe("local");
      expect(transportHeaders(personTransport(false, person))).toEqual({});
    }
  });

  it("marks the Editor outside without changing the loopback host or peer", () => {
    const policy = {
      throughTunnel: false,
      sessions: { macOnly: false },
      people: Object.freeze([editor]),
    };
    const outside = request(personTransport(true, "editor"));
    const local = request(personTransport(true, "owner"));
    expect(personTransport(true, "editor")).toBe("outside");
    expect(personTransport(true, "owner")).toBe("local");
    expect(isAuthoringGated(policy, outside)).toBe(true);
    expect(isAuthoringGated(policy, outside, owner)).toBe(true);
    expect(isAuthoringGated(policy, outside, editor)).toBe(false);
    expect(isAuthoringGated({ ...policy, people: [] }, outside, editor)).toBe(
      true,
    );
    expect(isAuthoringGated(policy, local, owner)).toBe(false);
  });
});
