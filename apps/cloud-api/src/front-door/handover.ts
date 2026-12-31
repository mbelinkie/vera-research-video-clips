// How the front door tells Authoring who is asking (#287). One signed statement
// about one exact request; the reader is front-door.ts in Script to Timeline.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { readPilotPeopleToken } from "../pilot-operations.ts";

export const FRONT_DOOR_HEADER = "x-vera-front-door";
export const SESSION_ENDED_PATH = "/front-door/session-ended";
const ITEM_USE_PATH = "/front-door/library-item-use";

export type Handover = {
  method: string;
  /** Exact request target, query included. */
  path: string;
  issuedAt: number;
  sessionId: string;
  expiresAt: number;
} & (
  | { kind: "http" | "upgrade"; personId: string; csrfToken: string }
  /** Page files, "this session has ended" and "is this item used?" speak for
   * no person. */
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

export type AuthoringAnswer = {
  authoring: "ok" | "refused" | "unreachable";
  problemReportsConfigured?: boolean;
};
/** Is the program on this port Authoring, and does it hold our secret? Asks for
 * one public page file, for nobody. */
export function askAuthoring(
  port: number,
  secret: string,
): Promise<AuthoringAnswer> {
  const path = "/next/app.js";
  const statement = signHandover(secret, {
    kind: "asset",
    method: "GET",
    path,
    issuedAt: Date.now(),
    sessionId: authoringSessionId("host probe"),
    expiresAt: Date.now() + 30_000,
  });
  return new Promise((done) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        timeout: 2_000,
        headers: {
          host: `127.0.0.1:${port}`,
          [FRONT_DOOR_HEADER]: statement,
        },
      },
      (response) => {
        const known = isAuthoringAnswer(
          secret,
          statement,
          response.headers[ANSWER_HEADER],
        );
        const readiness = response.headers["x-vera-problem-reports-configured"];
        response.destroy();
        if (!known || response.statusCode !== 200) {
          done({ authoring: "refused" });
          return;
        }
        done({
          authoring: "ok",
          ...((readiness === "true" || readiness === "false") && {
            problemReportsConfigured: readiness === "true",
          }),
        });
      },
    );
    outgoing.on("timeout", () => outgoing.destroy());
    outgoing.on("error", () => done({ authoring: "unreachable" }));
    outgoing.end();
  });
}

/** Does any script use this Library item (#1058)? Undefined unless Authoring
 * itself says yes or no: silence, a refusal or an older version is not "no". */
export function askItemUse(
  port: number,
  secret: string,
  itemId: string,
): Promise<boolean | undefined> {
  const path = `${ITEM_USE_PATH}?item=${itemId}`;
  const statement = signHandover(secret, {
    kind: "control",
    method: "POST",
    path,
    issuedAt: Date.now(),
    sessionId: authoringSessionId("library item use"),
    expiresAt: Date.now() + 30_000,
  });
  return new Promise((done) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        // The whole answer, not only its silences: the item stays locked.
        signal: AbortSignal.timeout(5_000),
        headers: {
          host: `127.0.0.1:${port}`,
          [FRONT_DOOR_HEADER]: statement,
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (part: string) => {
          body += part;
          if (body.length > 1_024) outgoing.destroy();
        });
        response.once("error", () => done(undefined));
        response.once("close", () => done(undefined));
        response.once("end", () => {
          if (
            response.statusCode !== 200 ||
            body.length > 1_024 ||
            !isAuthoringAnswer(
              secret,
              statement,
              response.headers[ANSWER_HEADER],
            )
          )
            return done(undefined);
          try {
            const { used } = JSON.parse(body) as { used?: unknown };
            done(typeof used === "boolean" ? used : undefined);
          } catch {
            done(undefined);
          }
        });
      },
    );
    outgoing.on("error", () => done(undefined));
    outgoing.end();
  });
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
