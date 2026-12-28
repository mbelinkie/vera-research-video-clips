import { randomUUID } from "node:crypto";
import {
  AudioSpeechTranscriptSchema,
  AudioTranscriptIdentitySchema,
  AudioTranscriptStatusSchema,
  type AudioTranscriptIdentity,
  type AudioTranscriptStatus,
  type AudioTranscriptClaim,
  type AudioTranscriptLease,
  type AudioTranscriptCompletion,
} from "@research-video/contracts";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";
import { readAudioReference } from "./library-audio-assets.ts";
import { readLibrarySource } from "./library-queries.ts";

type Session = Pick<SqlDatabase, "query">;
type Row = {
  speech_transcript: unknown;
  speech_state: "pending" | "no_speech" | "unavailable";
  speech_attempt: number;
  speech_token: string | null;
  speech_owner: string | null;
  speech_identity: unknown;
  active: boolean;
};

const conflict = () =>
  new CatalogConflictError("The transcript does not match this audio source.");
const fenced = () =>
  new CatalogConflictError(
    "This audio transcription attempt is no longer current.",
  );

async function readRow(
  tx: Session,
  projectId: string,
  sourceId: string,
  lock = false,
) {
  const {
    rows: [row],
  } = await tx.query<Row>(
    `SELECT speech_transcript, speech_state, speech_attempt, speech_token, speech_owner,
      speech_identity, COALESCE(speech_lease_until > clock_timestamp(), false) AS active
     FROM library_audio_assets WHERE project_id=$1 AND source_id=$2 ${lock ? "FOR UPDATE" : ""}`,
    [projectId, sourceId],
  );
  if (!row) throw new CatalogNotFoundError("This source has no kept audio.");
  return row;
}

function status(row: Row): AudioTranscriptStatus {
  const ready = row.speech_transcript !== null;
  if (ready) AudioSpeechTranscriptSchema.parse(row.speech_transcript);
  return AudioTranscriptStatusSchema.parse({
    state: ready ? "ready" : row.speech_state,
    attempt: row.speech_attempt,
    active: !ready && row.speech_state === "pending" && row.active,
  });
}

export async function readAudioTranscriptStatus(
  tx: Session,
  projectId: string,
  sourceId: string,
) {
  return status(await readRow(tx, projectId, sourceId));
}

function equalIdentity(a: AudioTranscriptIdentity, b: AudioTranscriptIdentity) {
  return (
    a.origin === b.origin &&
    a.audioSha256 === b.audioSha256 &&
    a.durationMs === b.durationMs
  );
}

async function verifyIdentity(
  tx: Session,
  projectId: string,
  sourceId: string,
  input: AudioTranscriptIdentity,
) {
  const ref = await readAudioReference(tx, projectId, sourceId);
  if (!ref) throw new CatalogNotFoundError("This source has no kept audio.");
  const source = await readLibrarySource(tx, projectId, sourceId);
  const { manifest } = ref;
  const expected = {
    origin: manifest.origin.kind,
    audioSha256:
      manifest.origin.kind === "file"
        ? manifest.origin.originalSha256
        : manifest.playbackSha256,
    durationMs: manifest.durationMs,
  };
  if (source.kind !== "audio" || !equalIdentity(input, expected))
    throw conflict();
  return expected;
}

// Called inside the catalog's current-membership write transaction. Serialize
// policy changes before locking the asset. No transaction spans recognition.
export async function claimAudioTranscriptJob(
  tx: Session,
  projectId: string,
  sourceId: string,
  userId: string,
  input: AudioTranscriptIdentity & { retry: boolean },
): Promise<AudioTranscriptClaim> {
  const {
    rows: [project],
  } = await tx.query<{ local_processing_state: string; state: string }>(
    "SELECT local_processing_state, state FROM projects WHERE id=$1 FOR NO KEY UPDATE",
    [projectId],
  );
  const row = await readRow(tx, projectId, sourceId, true);
  const identity = await verifyIdentity(tx, projectId, sourceId, input);
  const current = status(row);
  if (
    project?.state !== "active" ||
    project.local_processing_state !== "automatic" ||
    current.state === "ready" ||
    current.state === "no_speech" ||
    current.active ||
    (current.state === "unavailable" && !input.retry)
  ) {
    return { status: current, lease: null };
  }
  const token = randomUUID();
  await tx.query(
    `UPDATE library_audio_assets SET speech_state='pending', speech_attempt=speech_attempt+1,
       speech_token=$3, speech_owner=$4, speech_identity=$5::jsonb,
       speech_lease_until=clock_timestamp()+interval '2 minutes'
     WHERE project_id=$1 AND source_id=$2`,
    [projectId, sourceId, token, userId, JSON.stringify(identity)],
  );
  return {
    status: { state: "pending", active: true, attempt: current.attempt + 1 },
    lease: { ...identity, token },
  };
}

async function verifyLease(
  tx: Session,
  projectId: string,
  sourceId: string,
  userId: string,
  lease: AudioTranscriptLease,
) {
  const row = await readRow(tx, projectId, sourceId, true);
  await verifyIdentity(tx, projectId, sourceId, lease);
  if (
    row.speech_transcript !== null ||
    row.speech_state !== "pending" ||
    !row.active ||
    row.speech_token !== lease.token ||
    row.speech_owner !== userId ||
    !equalIdentity(
      AudioTranscriptIdentitySchema.parse(row.speech_identity),
      lease,
    )
  )
    throw fenced();
}

export async function renewAudioTranscriptJob(
  tx: Session,
  projectId: string,
  sourceId: string,
  userId: string,
  lease: AudioTranscriptLease,
) {
  await verifyLease(tx, projectId, sourceId, userId, lease);
  const { rows } = await tx.query(
    `UPDATE library_audio_assets SET speech_lease_until=clock_timestamp()+interval '2 minutes'
      WHERE project_id=$1 AND source_id=$2 AND speech_token=$3 AND speech_owner=$4
        AND speech_lease_until > clock_timestamp() RETURNING source_id`,
    [projectId, sourceId, lease.token, userId],
  );
  if (!rows.length) throw fenced();
  return readAudioTranscriptStatus(tx, projectId, sourceId);
}

export async function completeAudioTranscriptJob(
  tx: Session,
  projectId: string,
  sourceId: string,
  userId: string,
  input: AudioTranscriptCompletion,
) {
  await verifyLease(tx, projectId, sourceId, userId, input);
  const transcript =
    input.outcome === "ready"
      ? AudioSpeechTranscriptSchema.parse(input.transcript)
      : null;
  if (
    transcript &&
    (transcript.audioSha256 !== input.audioSha256 ||
      transcript.segments.some((segment) => segment.endMs > input.durationMs))
  )
    throw conflict();
  const state =
    input.outcome === "no_speech" || input.outcome === "unavailable"
      ? input.outcome
      : "pending";
  const { rows } = await tx.query(
    `UPDATE library_audio_assets SET speech_transcript=$3::jsonb, speech_state=$4,
       speech_token=NULL, speech_owner=NULL, speech_lease_until=NULL
     WHERE project_id=$1 AND source_id=$2 AND speech_token=$5 AND speech_owner=$6
       AND speech_lease_until > clock_timestamp() AND speech_transcript IS NULL
       AND speech_state='pending' RETURNING source_id`,
    [
      projectId,
      sourceId,
      transcript ? JSON.stringify(transcript) : null,
      state,
      input.token,
      userId,
    ],
  );
  if (!rows.length) throw fenced();
  return readAudioTranscriptStatus(tx, projectId, sourceId);
}
