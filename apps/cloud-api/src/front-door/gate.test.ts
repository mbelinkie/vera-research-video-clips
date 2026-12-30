import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import {
  isAuthoringGated,
  needsNamedAuthoringSession,
  researchInstead,
} from "./gate.ts";

const id = "123e4567-e89b-42d3-a456-426614174000";
const other = "123e4567-e89b-42d3-a456-426614174001";
const request = (
  host: string,
  peer: string,
  extra: Record<string, string> = {},
) =>
  ({
    headers: { host, ...extra },
    raw: { socket: { remoteAddress: peer } },
  }) as unknown as FastifyRequest;

describe("named Authoring gate", () => {
  const policy = {
    throughTunnel: false,
    sessions: { macOnly: false },
    people: [id],
  };
  it("keeps the local, owner, global and unconfigured cases unchanged", () => {
    for (const req of [
      request("localhost:43111", "127.0.0.1"),
      request("[::1]", "::1"),
      request("127.0.0.1", "::ffff:127.0.0.1"),
    ]) {
      expect(isAuthoringGated(undefined, req, id)).toBe(true);
      expect(needsNamedAuthoringSession(undefined, req)).toBe(false);
      expect(isAuthoringGated(policy, req)).toBe(false);
      expect(isAuthoringGated({ ...policy, people: [] }, req)).toBe(false);
      expect(needsNamedAuthoringSession(policy, req)).toBe(false);
    }
    const outside = request("vera.example", "192.0.2.1");
    for (const allowed of [
      { ...policy, throughTunnel: true },
      { ...policy, sessions: { macOnly: true } },
    ]) {
      expect(isAuthoringGated(allowed, outside)).toBe(false);
      expect(needsNamedAuthoringSession(allowed, outside)).toBe(false);
    }
  });

  it("adds only the verified account exception, never identity or proxy claims", () => {
    for (const req of [
      request("vera.example", "127.0.0.1"),
      request("localhost", "192.0.2.1"),
      request("localhost:43111", "127.0.0.1", {
        "cf-ray": "synthetic",
        "x-user-id": id,
        "x-forwarded-for": "127.0.0.1",
      }),
      request("localhost", "127.0.0.1", { forwarded: "for=127.0.0.1" }),
    ]) {
      expect(needsNamedAuthoringSession(policy, req)).toBe(true);
      expect(isAuthoringGated(policy, req)).toBe(true);
      expect(isAuthoringGated(policy, req, other)).toBe(true);
      expect(isAuthoringGated(policy, req, id)).toBe(false);
      for (const legacy of [
        { throughTunnel: false, sessions: { macOnly: false } },
        { ...policy, people: [] },
      ]) {
        expect(isAuthoringGated(legacy, req, id)).toBe(true);
        expect(needsNamedAuthoringSession(legacy, req)).toBe(false);
      }
    }
  });

  it("keeps the refusal redirect independent of project lookup", () => {
    expect(researchInstead(`/p/${id}/authoring?x=1`)).toBe(`/p/${id}/research`);
    expect(researchInstead(`/p/${other}/authoring`)).toBe(
      `/p/${other}/research`,
    );
    expect(researchInstead(`/p/${other}/authoring/extra`)).toBeUndefined();
  });
});
