// Who Authoring is closed to for now (#306), in one place: the front door
// refuses by it, and home and the header say "Not available yet" by it.
import type { FastifyRequest } from "fastify";
import { proxyHeaderPattern } from "../pilot-operations.ts";

const loopbackHost = (host: string | undefined) =>
  /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/u.test(host ?? "");
const loopbackPeer = (address: string | undefined) =>
  ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "");

type AuthoringPolicy = {
  throughTunnel: boolean;
  sessions: { macOnly: boolean };
  people?: readonly string[];
};

/**
 * The old tunnel switch and local exceptions stay intact. The only additional
 * exception is a verified catalog actor on the configured list (#1191).
 * Without Authoring configuration nobody may enter.
 */
export const isAuthoringGated = (
  authoring: AuthoringPolicy | undefined,
  request: FastifyRequest,
  verifiedUserId?: string,
): boolean =>
  !authoring ||
  (!authoring.throughTunnel &&
    !authoring.sessions.macOnly &&
    !(
      verifiedUserId !== undefined && authoring.people?.includes(verifiedUserId)
    ) &&
    (!loopbackPeer(request.raw.socket.remoteAddress) ||
      !loopbackHost(request.headers.host) ||
      Object.keys(request.headers).some((name) =>
        proxyHeaderPattern.test(name),
      )));

/** Only this branch needs a full session lookup to decide the named exception. */
export const needsNamedAuthoringSession = (
  authoring: AuthoringPolicy | undefined,
  request: FastifyRequest,
): boolean =>
  Boolean(authoring?.people?.length) && isAuthoringGated(authoring, request);

const authoringPage =
  /^\/p\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/authoring(?:\?|$)/u;

/**
 * Where a gated person's Authoring address opens instead. It is decided from
 * the address alone, before anything is looked up, so it is the same for a
 * project that does not exist and for one the person may not see.
 */
export const researchInstead = (target: string): string | undefined => {
  const project = authoringPage.exec(target)?.[1];
  return project && `/p/${project}/research`;
};
