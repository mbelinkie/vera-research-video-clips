// Who last changed each script, for one person's home (#1103). Authoring says
// who by id and when; the catalog decides what this person may be told.
import { request } from "node:http";
import { z } from "zod";
import {
  ANSWER_HEADER,
  authoringSessionId,
  FRONT_DOOR_HEADER,
  isAuthoringAnswer,
  signHandover,
} from "./handover.ts";

const LAST_CHANGES_PATH = "/front-door/last-changes";
/** The whole answer. Home waits for it, so it is short. */
const DEADLINE_MS = 500;
const MAX_ANSWER_BYTES = 256 * 1024;
const AnswerSchema = z.object({
  projects: z.array(
    z.object({
      projectId: z.string().uuid(),
      actorId: z.string().uuid(),
      at: z.string().datetime({ offset: true }),
    }),
  ),
});

/** Undefined unless Authoring itself answers in time: silence, a refusal or an
 * older version is not "nobody changed anything". */
export async function askLastChanges(
  { port, secret }: { port: number; secret: string },
  personId: string,
) {
  // Named in the address only: a `control` statement speaks for no person.
  const path = `${LAST_CHANGES_PATH}?person=${personId}`;
  const statement = signHandover(secret, {
    kind: "control",
    method: "POST",
    path,
    issuedAt: Date.now(),
    sessionId: authoringSessionId("last changes"),
    expiresAt: Date.now() + 30_000,
  });
  const body = await new Promise<string | undefined>((done) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(DEADLINE_MS),
        headers: {
          host: `127.0.0.1:${port}`,
          [FRONT_DOOR_HEADER]: statement,
        },
      },
      (response) => {
        response.once("error", () => done(undefined));
        response.once("close", () => done(undefined));
        if (
          response.statusCode !== 200 ||
          !isAuthoringAnswer(secret, statement, response.headers[ANSWER_HEADER])
        ) {
          response.destroy();
          return;
        }
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (part: string) => {
          text += part;
          if (text.length > MAX_ANSWER_BYTES) response.destroy();
        });
        response.once("end", () => done(text));
      },
    );
    outgoing.on("error", () => done(undefined));
    outgoing.end();
  });
  if (body === undefined) return undefined;
  try {
    return AnswerSchema.parse(JSON.parse(body)).projects;
  } catch {
    return undefined;
  }
}
