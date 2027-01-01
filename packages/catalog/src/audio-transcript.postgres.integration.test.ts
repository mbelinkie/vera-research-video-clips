import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import {
  AudioWaveformDetailCount,
  encodeAudioWaveformDetail,
  CreateSourceRequestSchema,
  AudioTranscriptClaimSchema,
  type AudioTranscriptIdentity,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";
import {
  copySourceEvidence,
  sourceEvidenceMatches,
} from "./library-import-evidence.ts";

const url = process.env.VERA1006_TEST_PG_URL;
const enabled =
  Boolean(url) && process.env.VERA1006_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

it.skipIf(!enabled)(
  "migrates old audio and fences independent PostgreSQL recognition claims, renewal, policy and completion",
  async () => {
    const parsed = new URL(url!);
    const name = decodeURIComponent(parsed.pathname.slice(1));
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ||
      !/^vera1006_test_[a-zA-Z0-9_]+$/u.test(name) ||
      parsed.search ||
      parsed.hash
    )
      throw Error("A disposable loopback vera1006_test_ database is required");
    const pools = [
      new Pool({ connectionString: url, max: 2 }),
      new Pool({ connectionString: url, max: 2 }),
    ];
    const [a, b] = pools.map((pool) => new ConnectionAffineDatabase(pool)) as [
      ConnectionAffineDatabase,
      ConnectionAffineDatabase,
    ];
    const prior = await mkdtemp(join(tmpdir(), "audio-before-migration-"));
    try {
      const current = (
        await a.query(
          "SELECT current_database() AS name, inet_server_addr()::text AS address",
        )
      ).rows[0];
      if (
        current?.name !== name ||
        !["127.0.0.1/32", "::1/128", "127.0.0.1", "::1"].includes(
          String(current?.address),
        )
      )
        throw Error("Wrong database");
      const existing = await a.query(
        "SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' UNION ALL SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' UNION ALL SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'",
      );
      if (existing.rows.length) throw Error("An empty database is required");
      const backendIds = await Promise.all(
        [a, b].map(
          async (db) =>
            (await db.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid,
        ),
      );
      expect(new Set(backendIds).size).toBe(2);
      const migrations = new URL("../../db-cloud/migrations/", import.meta.url);
      // A live database already has the later migrations: only 0116 is missing.
      for (const file of await readdir(migrations))
        if (/^\d+_.+\.sql$/u.test(file) && !file.startsWith("0116_"))
          await copyFile(new URL(file, migrations), join(prior, file));
      await runCloudMigrations(a, prior);

      const store = new MemoryTranscriptObjectStore();
      const left = new SharedProjectCatalog(a, store);
      const right = new SharedProjectCatalog(b, store);
      const owner = { userId: randomUUID(), externalSubject: "pg:audio-owner" };
      const editor = {
        userId: randomUUID(),
        externalSubject: "pg:audio-editor",
      };
      await left.registerUser(owner, "Audio owner");
      await right.registerUser(editor, "Audio editor");
      const project = await left.createProject(owner, {
        name: "Audio claims",
        kind: "shared",
      });
      const other = await left.createProject(owner, {
        name: "Other audio project",
        kind: "shared",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        project.id,
        editor.userId,
        "editor",
      );
      const bytes = Buffer.from("synthetic kept audio");
      const hash = createHash("sha256").update(bytes).digest("hex");
      const identity: AudioTranscriptIdentity = {
        origin: "url",
        audioSha256: hash,
        durationMs: 1000,
      };
      const transcript = {
        audioSha256: hash,
        language: "en",
        model: "fixture",
        segments: [{ startMs: 100, endMs: 500, text: "First verified result" }],
      };
      const waveformDetail = encodeAudioWaveformDetail(
        Array.from({ length: AudioWaveformDetailCount }, (_, i) => (i % 9) / 8),
      );
      const create = (detail?: string) =>
        left.library.publishAudio(
          owner,
          project.id,
          CreateSourceRequestSchema.parse({
            kind: "audio",
            bibliography: {
              title: { value: "Synthetic audio", state: "confirmed" },
            },
            details: { durationMs: identity.durationMs },
            idempotencyKey: randomUUID(),
          }),
          {
            origin: { kind: "url" },
            playbackDurationMs: 1000,
            durationMs: 1000,
            peaks: Array(256).fill(0),
            mimeType: "audio/wav",
          },
          bytes,
          detail,
        );
      const legacy = await create();
      const source = await create();
      await a.query(
        "UPDATE library_audio_assets SET speech_transcript=$3::jsonb WHERE project_id=$1 AND source_id=$2",
        [project.id, legacy.id, JSON.stringify(transcript)],
      );
      expect(await runCloudMigrations(a)).toEqual([
        "0116_library_audio_transcript_jobs",
      ]);
      expect(
        await left.library.getAudioTranscriptStatus(
          owner,
          project.id,
          legacy.id,
        ),
      ).toEqual({ state: "ready", active: false, attempt: 0 });
      expect(
        await left.library.claimAudioTranscript(
          owner,
          project.id,
          legacy.id,
          identity,
        ),
      ).toMatchObject({ lease: null, status: { state: "ready" } });
      expect(
        await right.library.getAudioTranscript(editor, project.id, legacy.id),
      ).toEqual(transcript);
      // A sound saved before this change opens with its own 256 peaks. A new
      // one keeps that same strict manifest, with its detail stored beside it.
      const detailed = await create(waveformDetail);
      const manifests = await Promise.all(
        [legacy, detailed].map(({ id }) =>
          right.library.getAudioManifest(editor, project.id, id),
        ),
      );
      expect(manifests[1]).toEqual(manifests[0]);
      expect(manifests[0]!.peaks).toHaveLength(256);
      expect(
        await right.library.getAudioWaveform(editor, project.id, legacy.id),
      ).toEqual({ detail: null });
      expect(
        await right.library.getAudioWaveform(editor, project.id, detailed.id),
      ).toEqual({ detail: waveformDetail });
      await expect(create("AAAA")).rejects.toThrow();
      // A rolled-back server saves words over a dead claim or "no speech"
      // without knowing these columns. Its save must work, and then win.
      for (const outcome of ["claimed", "no_speech"] as const) {
        const rolledBack = await create();
        const { lease: held } = await left.library.claimAudioTranscript(
          owner,
          project.id,
          rolledBack.id,
          identity,
        );
        if (outcome === "no_speech")
          await left.library.completeAudioTranscript(
            owner,
            project.id,
            rolledBack.id,
            { ...held!, outcome },
          );
        await a.query(
          "UPDATE library_audio_assets SET speech_transcript=COALESCE(speech_transcript, $3::jsonb) WHERE project_id=$1 AND source_id=$2",
          [project.id, rolledBack.id, JSON.stringify(transcript)],
        );
        expect(
          await right.library.getAudioTranscriptStatus(
            editor,
            project.id,
            rolledBack.id,
          ),
        ).toMatchObject({ state: "ready", active: false });
      }

      const claim = (
        catalog: SharedProjectCatalog,
        actor: typeof owner,
        id = source.id,
        retry = false,
      ) =>
        catalog.library.claimAudioTranscript(actor, project.id, id, {
          ...identity,
          retry,
        });
      const claims = await Promise.all([
        claim(left, owner),
        claim(right, editor),
      ]);
      for (const result of claims) AudioTranscriptClaimSchema.parse(result);
      expect(claims.filter((result) => result.lease !== null)).toHaveLength(1);
      expect(claims.map((result) => result.status)).toEqual([
        { state: "pending", active: true, attempt: 1 },
        { state: "pending", active: true, attempt: 1 },
      ]);
      const ownerWon = !!claims[0]!.lease;
      const winner = ownerWon ? owner : editor;
      const loser = ownerWon ? editor : owner;
      const lease = (claims[0]!.lease ?? claims[1]!.lease)!;
      expect(
        await right.library.getAudioTranscriptStatus(
          editor,
          project.id,
          source.id,
        ),
      ).toEqual({ state: "pending", active: true, attempt: 1 });
      await expect(
        left.library.completeAudioTranscript(loser, project.id, source.id, {
          ...lease,
          outcome: "ready",
          transcript,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        left.library.completeAudioTranscript(owner, other.id, source.id, {
          ...lease,
          outcome: "no_speech",
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        left.library.completeAudioTranscript(winner, project.id, source.id, {
          ...lease,
          audioSha256: "a".repeat(64),
          outcome: "no_speech",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        left.library.completeAudioTranscript(winner, project.id, source.id, {
          ...lease,
          origin: "file",
          outcome: "no_speech",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        left.library.completeAudioTranscript(winner, project.id, source.id, {
          ...lease,
          outcome: "ready",
          transcript: {
            ...transcript,
            segments: [{ startMs: 100, endMs: 1001, text: "Out of bounds" }],
          },
        }),
      ).rejects.toMatchObject({ statusCode: 409 });

      const expire = () =>
        a.query(
          "UPDATE library_audio_assets SET speech_lease_until=clock_timestamp()-interval '1 second' WHERE project_id=$1 AND source_id=$2",
          [project.id, source.id],
        );
      await a.query(
        "UPDATE library_audio_assets SET speech_lease_until=clock_timestamp()+interval '1 second' WHERE project_id=$1 AND source_id=$2",
        [project.id, source.id],
      );
      expect(
        await right.library.renewAudioTranscript(
          winner,
          project.id,
          source.id,
          lease,
        ),
      ).toMatchObject({ active: true, attempt: 1 });
      expect(
        (
          await a.query(
            "SELECT speech_lease_until > clock_timestamp()+interval '1 minute' AS renewed FROM library_audio_assets WHERE source_id=$1",
            [source.id],
          )
        ).rows[0]?.renewed,
      ).toBe(true);
      await expire();
      await expect(
        left.library.completeAudioTranscript(winner, project.id, source.id, {
          ...lease,
          outcome: "no_speech",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      const replacement = (await claim(right, loser)).lease!;
      expect(replacement.token).not.toBe(lease.token);
      await expect(
        left.library.renewAudioTranscript(winner, project.id, source.id, lease),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        left.library.completeAudioTranscript(winner, project.id, source.id, {
          ...lease,
          outcome: "ready",
          transcript,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });

      // A pause stops new claims, but does not discard a current authorized result.
      await left.updateProjectLocalProcessing(owner, project.id, {
        state: "paused",
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      });
      const waiting = await create();
      expect(await claim(left, owner, waiting.id)).toEqual({
        status: { state: "pending", active: false, attempt: 0 },
        lease: null,
      });
      expect(
        await right.library.completeAudioTranscript(
          loser,
          project.id,
          source.id,
          { ...replacement, outcome: "ready", transcript },
        ),
      ).toEqual({ state: "ready", active: false, attempt: 2 });
      expect(
        await left.library.getAudioTranscript(owner, project.id, source.id),
      ).toEqual(transcript);
      await expect(
        right.library.completeAudioTranscript(loser, project.id, source.id, {
          ...replacement,
          outcome: "no_speech",
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await claim(left, owner, source.id, true)).toMatchObject({
        lease: null,
        status: { state: "ready" },
      });
      await left.updateProjectLocalProcessing(owner, project.id, {
        state: "automatic",
        expectedVersion: 2,
        idempotencyKey: randomUUID(),
      });

      const failed = (await claim(left, owner, waiting.id)).lease!;
      expect(
        await left.library.completeAudioTranscript(
          owner,
          project.id,
          waiting.id,
          { ...failed, outcome: "unavailable" },
        ),
      ).toEqual({ state: "unavailable", attempt: 1, active: false });
      expect(await claim(right, editor, waiting.id)).toMatchObject({
        lease: null,
        status: { state: "unavailable" },
      });
      const retried = (await claim(right, editor, waiting.id, true)).lease!;
      expect(retried.token).not.toBe(failed.token);
      // Current membership is checked again, not just the actor bound at claim.
      const member = (await left.listMembers(owner, project.id)).find(
        (member) => member.userId === editor.userId,
      )!;
      await left.changeMemberRole(
        owner,
        project.id,
        editor.userId,
        "viewer",
        member.version,
      );
      await expect(
        right.library.completeAudioTranscript(editor, project.id, waiting.id, {
          ...retried,
          outcome: "no_speech",
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        right.library.renewAudioTranscript(
          editor,
          project.id,
          waiting.id,
          retried,
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(claim(right, editor, waiting.id)).rejects.toMatchObject({
        statusCode: 403,
      });
      await a.query(
        "UPDATE library_audio_assets SET speech_lease_until=clock_timestamp()-interval '1 second' WHERE project_id=$1 AND source_id=$2",
        [project.id, waiting.id],
      );
      const recovered = (await claim(left, owner, waiting.id)).lease!;
      expect(
        await left.library.completeAudioTranscript(
          owner,
          project.id,
          waiting.id,
          { ...recovered, outcome: "no_speech" },
        ),
      ).toEqual({ state: "no_speech", attempt: 3, active: false });
      expect(await claim(left, owner, waiting.id, true)).toMatchObject({
        lease: null,
        status: { state: "no_speech" },
      });
      await expect(
        left.library.completeAudioTranscript(owner, project.id, waiting.id, {
          ...recovered,
          outcome: "ready",
          transcript,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(
        await right.library.getAudioTranscriptStatus(
          editor,
          project.id,
          waiting.id,
        ),
      ).toEqual({ state: "no_speech", attempt: 3, active: false });
      expect(
        await right.library.getAudioTranscript(editor, project.id, waiting.id),
      ).toBeNull();
      // Copy verified evidence, not an active claim from another project.
      const copied = await left.library.createSource(
        owner,
        other.id,
        CreateSourceRequestSchema.parse({
          kind: "audio",
          bibliography: {
            title: { value: "Copied audio", state: "confirmed" },
          },
          details: { durationMs: identity.durationMs },
          idempotencyKey: randomUUID(),
        }),
      );
      await a.withTransaction(() =>
        copySourceEvidence(
          a,
          project.id,
          waiting.id,
          other.id,
          copied.id,
          owner.userId,
          { remaining: 0, chargeWrites: undefined },
        ),
      );
      expect(
        await sourceEvidenceMatches(
          a,
          project.id,
          waiting.id,
          other.id,
          copied.id,
        ),
      ).toBe(true);
      expect(
        await left.library.getAudioTranscriptStatus(owner, other.id, copied.id),
      ).toEqual({ state: "no_speech", active: false, attempt: 0 });
      expect(
        await left.library.claimAudioTranscript(owner, other.id, copied.id, {
          ...identity,
          retry: true,
        }),
      ).toMatchObject({ lease: null, status: { state: "no_speech" } });
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
      await rm(prior, { recursive: true, force: true });
    }
  },
  120_000,
);
