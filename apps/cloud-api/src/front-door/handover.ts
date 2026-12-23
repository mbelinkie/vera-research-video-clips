// How the front door tells Authoring who is asking (#287). One signed statement
// about one exact request; the reader is front-door.ts in Script to Timeline.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readPilotPeopleToken } from "../pilot-operations.ts";

export const FRONT_DOOR_HEADER = "x-vera-front-door";
export const SESSION_ENDED_PATH = "/front-door/session-ended";

export type Handover = {
  method: string;
  /** Exact request target, query included. */
  path: string;
  issuedAt: number;
  sessionId: string;
  expiresAt: number;
} & (
  | { kind: "http" | "upgrade"; personId: string; csrfToken: string }
  /** Page files and "this session has ended" speak for no person. */
  | { kind: "asset" | "control" }
);

export function signHandover(secret: string, handover: Handover): string {
  const claims = Buffer.from(JSON.stringify(handover)).toString("base64url");
  const signature = createHmac("sha256", secret)
    .update("vera-front-door/v1\n")
    .update(claims)
    .digest("base64url");
  return `v1.${claims}.${signature}`;
}

export const ANSWER_HEADER = "x-vera-front-door-answer";
/** Only a holder of the secret can answer the exact statement it was sent, so
 * another program on Authoring's port can never serve a page as VERA. */
export function isAuthoringAnswer(
  secret: string,
  statement: string,
  answer: unknown,
): boolean {
  const expected = createHmac("sha256", secret)
    .update("vera-front-door-answer/v1\n")
    .update(statement)
    .digest();
  const actual = Buffer.from(
    typeof answer === "string" ? answer : "",
    "base64url",
  );
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Authoring needs to recognise a session, never to be able to use it here. */
export const authoringSessionId = (sessionKey: string) =>
  createHash("sha256")
    .update("vera-authoring-session\n" + sessionKey)
    .digest("base64url");

/** The same rules as the other private pilot token files: owner-only, no links. */
export async function readFrontDoorSecret(path: string): Promise<string> {
  try {
    const secret = await readPilotPeopleToken(path);
    if (new Set(secret).size >= 16) return secret;
  } catch {
    // Neither the path nor the reason belongs in a log.
  }
  throw new Error(
    "AUTHORING_FRONT_DOOR_SECRET_FILE must be a private file (0600) holding one random 43-128 character secret.",
  );
}
