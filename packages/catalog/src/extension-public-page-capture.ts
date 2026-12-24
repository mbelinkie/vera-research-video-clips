import { randomUUID } from "node:crypto";
import {
  findCaptureQuote,
  PageCaptureRequestSchema,
  type PageCaptureRequest,
  type ExtensionCaptureRequest,
  type PageCaptureInput,
  type PageCaptureObservation,
  type PageCaptureEngine,
  type PageCaptureRefusal,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import type { TranscriptObjectStore } from "@research-video/storage";
import {
  createRetainedPublicPageCaptureService,
  type RetainedPublicPageCapturePin,
} from "./public-page-capture.ts";

type Session = Pick<SqlDatabase, "query">;
type Reason =
  | PageCaptureRefusal
  | "different_page"
  | "sign_in_page"
  | "quote_not_unique"
  | "storage_unavailable"
  | "access_revoked"
  | "quote_changed";
type Anchor = { piece: "top" | "passage"; start: number; end: number };
export type PublicPageCaptureStatus = {
  state: "queued" | "running" | "matched" | "not_matching";
  reason?: Reason;
  quoteAnchor?: Anchor;
};

function exactPageAddress(raw: string) {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
}
const normalizedTitle = (title: string) =>
  title.normalize("NFC").trim().replace(/\s+/gu, " ");

export function assessPublicPageCapture(
  input: PageCaptureInput,
  expectedTitle: string | null,
  observation: PageCaptureObservation,
  articleSample: string | null = null,
):
  | { state: "matched"; quoteAnchor?: Anchor }
  | { state: "not_matching"; reason: Reason } {
  if (observation.hidden.includes("sign_in_box"))
    return { state: "not_matching", reason: "sign_in_page" };
  // Deliberately conservative: even a different path/query on the same host
  // is not proof of the captured article. Never rewrite the source citation.
  if (
    exactPageAddress(input.url) !== exactPageAddress(observation.finalUrl) ||
    (expectedTitle &&
      normalizedTitle(expectedTitle) !== normalizedTitle(observation.title))
  )
    return { state: "not_matching", reason: "different_page" };
  if (!input.quote) {
    // A matching address and title alone cannot distinguish a login/paywall
    // shell from the article that Chrome actually displayed.
    if (
      !articleSample ||
      !findCaptureQuote(observation.top.words, { text: articleSample }).length
    )
      return { state: "not_matching", reason: "different_page" };
    return { state: "matched" };
  }
  const matches: Anchor[] = [];
  for (const piece of ["top", "passage"] as const) {
    const words = observation[piece]?.words;
    if (words)
      for (const match of findCaptureQuote(words, input.quote))
        matches.push({ piece, ...match });
  }
  return matches.length === 1
    ? { state: "matched", quoteAnchor: matches[0]! }
    : { state: "not_matching", reason: "quote_not_unique" };
}

// Called inside the same authorized transaction as the original Chrome receipt.
export async function enqueueExtensionPublicPageCapture(
  tx: Session,
  projectId: string,
  input: ExtensionCaptureRequest,
) {
  if (
    input.kind === "audio" ||
    input.repairCaptureId ||
    !input.publicPageCaptureRequested
  )
    return;
  const url = new URL(input.url);
  url.hash = "";
  if (
    /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/iu.test(
      url.hostname.replace(/\.$/u, ""),
    )
  )
    return;
  const request = PageCaptureRequestSchema.safeParse({
    url: url.href,
    widthPoints: 900,
    ...(input.kind === "quote" && {
      quote: {
        text: input.quote.text,
        surroundingWords: input.quote.surroundingWords,
      },
    }),
  });
  // A quote larger than the capture-engine contract remains a Chrome-only save.
  if (!request.success) {
    await tx.query(
      `INSERT INTO extension_public_page_capture_jobs
       (project_id,capture_id,request,state,reason) VALUES($1,$2,'{}'::jsonb,'not_matching','page_refused')`,
      [projectId, input.requestId],
    );
    return;
  }
  await tx.query(
    `INSERT INTO extension_public_page_capture_jobs(project_id,capture_id,request,expected_title,article_sample)
     VALUES($1,$2,$3::jsonb,$4,$5)`,
    [
      projectId,
      input.requestId,
      JSON.stringify(request.data),
      input.documentTitle ?? input.metadata.title ?? null,
      input.kind === "page" && input.articleText
        ? input.articleText
            .trim()
            .split(/\s+/u)
            .slice(0, 12)
            .join(" ")
            .slice(0, 1000)
        : null,
    ],
  );
}

type Job = {
  project_id: string;
  capture_id: string;
  source_id: string;
  actor_id: string;
  request: unknown;
  expected_title: string | null;
  article_sample: string | null;
};

/** Trusted server composition only. No engine is registered in production by
 * this ticket. Claims survive restarts; expired claims cannot publish a result. */
export function createExtensionPublicPageCaptureRunner(
  db: Session,
  store: TranscriptObjectStore,
  engines: readonly PageCaptureEngine[],
) {
  const service = createRetainedPublicPageCaptureService(store, engines);
  let active = false;
  return async function runOnce() {
    if (active) return false;
    active = true;
    try {
      const token = randomUUID();
      const { rows } = await db.query<Job>(
        `WITH candidate AS (
           SELECT j.project_id,j.capture_id FROM extension_public_page_capture_jobs j
           WHERE (j.state='queued' AND j.available_at <= now())
              OR (j.state='running' AND j.lease_until <= now())
           ORDER BY j.available_at,j.project_id,j.capture_id
           LIMIT 1 FOR UPDATE SKIP LOCKED
         ), claimed AS (
           UPDATE extension_public_page_capture_jobs j
           SET state='running',claim_token=$1,lease_until=now()+interval '5 minutes',reason=NULL
           FROM candidate c WHERE j.project_id=c.project_id AND j.capture_id=c.capture_id
           RETURNING j.*
         )
         SELECT j.project_id,j.capture_id,j.request,j.expected_title,j.article_sample,c.source_id,c.actor_id
         FROM claimed j JOIN extension_captures c USING(project_id,capture_id)`,
        [token],
      );
      const job = rows[0];
      if (!job) return false;
      const finish = async (
        status: PublicPageCaptureStatus,
        pin?: RetainedPublicPageCapturePin,
        request?: PageCaptureRequest,
      ) => {
        await db.query(
          `UPDATE extension_public_page_capture_jobs j
           SET state=CASE WHEN NOT permitted OR NOT same_quote THEN 'not_matching' ELSE $4 END,
               reason=CASE WHEN NOT permitted THEN 'access_revoked' WHEN NOT same_quote THEN 'quote_changed' ELSE $5 END,
               pin=CASE WHEN permitted THEN $6::jsonb ELSE NULL END,
               quote_anchor=CASE WHEN permitted AND same_quote THEN $7::jsonb ELSE NULL END,
               claim_token=NULL,lease_until=NULL,available_at=now()+interval '1 minute'
           FROM (
             SELECT EXISTS(SELECT 1 FROM project_members m JOIN users u ON u.id=m.user_id
                         WHERE m.project_id=c.project_id AND m.user_id=c.actor_id AND NOT u.admission_disabled
                           AND m.role IN ('owner','administrator','editor','researcher')) AS permitted,
                    ($8::text IS NULL OR coalesce(i.content->>'text'=$8 AND
                      coalesce(i.content->'surroundingWords','{}'::jsonb)=$9::jsonb, false)) AS same_quote
             FROM extension_captures c
             LEFT JOIN library_items i ON i.project_id=c.project_id AND i.id=c.item_id
             WHERE c.project_id=$1 AND c.capture_id=$2
           ) checks
           WHERE j.project_id=$1 AND j.capture_id=$2 AND j.claim_token=$3 AND j.lease_until>now()`,
          [
            job.project_id,
            job.capture_id,
            token,
            status.state,
            status.reason ?? null,
            pin ? JSON.stringify(pin) : null,
            status.quoteAnchor ? JSON.stringify(status.quoteAnchor) : null,
            request?.quote?.text ?? null,
            JSON.stringify(request?.quote?.surroundingWords ?? {}),
          ],
        );
      };
      const membership = await db.query(
        `SELECT 1 FROM project_members m JOIN users u ON u.id=m.user_id
          WHERE m.project_id=$1 AND m.user_id=$2 AND NOT u.admission_disabled
            AND m.role IN ('owner','administrator','editor','researcher')`,
        [job.project_id, job.actor_id],
      );
      if (!membership.rows.length) {
        await finish({ state: "not_matching", reason: "access_revoked" });
        return true;
      }
      try {
        const request = PageCaptureRequestSchema.parse(job.request);
        const saved = await service.captureAndSave(
          job.project_id,
          job.source_id,
          request,
        );
        if (saved.status === "refused") {
          await finish({
            state:
              saved.reason === "engine_unavailable" ? "queued" : "not_matching",
            reason: saved.detail ?? saved.reason,
          });
        } else {
          const read = await service.read(
            job.project_id,
            job.source_id,
            saved.pin,
          );
          await finish(
            assessPublicPageCapture(
              request,
              job.expected_title,
              read.observation,
              job.article_sample,
            ),
            saved.pin,
            request,
          );
        }
      } catch {
        // Never propagate an engine error or URL to logs.
        await finish({ state: "queued", reason: "storage_unavailable" });
      }
      return true;
    } finally {
      active = false;
    }
  };
}
