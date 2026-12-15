import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import { loadConfig } from "@research-video/config";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import { createTranscriptPipelineExecutor } from "../../apps/worker/src/pipeline.ts";
import { ClaimingTranscriptionWorker } from "../../apps/worker/src/worker.ts";
import {
  createPilotWorkerAdapter,
  checkPilotTools,
  pilotProducerSubject,
} from "../../scripts/pilot-host/worker.ts";

it("requires the configured issuer, exact Producer UUID and local providers", async () => {
  const issuer =
    "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example";
  const identity = `cognito:${issuer}#${randomUUID()}`;
  const config = { ...loadConfig({}), cognitoIssuer: issuer };
  expect(pilotProducerSubject(config, identity)).toBe(identity);
  for (const bad of [
    undefined,
    identity + "oops",
    identity.replace("Example", "Other"),
  ])
    expect(() => pilotProducerSubject(config, bad)).toThrow("Producer");
  expect(() =>
    pilotProducerSubject(
      { ...config, workerExecutionLocation: "hosted" },
      identity,
    ),
  ).toThrow("local");
  await expect(
    checkPilotTools({
      ...config,
      captionProvider: "yt-dlp",
      ytDlpPath: process.execPath,
    }),
  ).resolves.toBeUndefined();
});

it("publishes the Producer's fixture through the real local catalog and leaves another submitter queued", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-270-worker-"));
  const database = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new LocalTranscriptObjectStore(join(root, "objects")),
    );
    const owner = { userId: randomUUID(), externalSubject: "fixture:owner" };
    const other = { userId: randomUUID(), externalSubject: "fixture:other" };
    await catalog.registerUser(owner, "Pilot Owner", "pilot_owner");
    await catalog.registerUser(other, "Other User", "other_user");
    const project = await catalog.createProject(owner, {
      name: "Pilot fixture",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      other.userId,
      "researcher",
    );
    const submit = (actor: typeof owner, id: string) =>
      catalog.addVideo(
        actor,
        project.id,
        {
          youtubeVideoId: id,
          title: "Fixture",
          canonicalUrl: "https://www.youtube.com/watch?v=" + id,
          sourceLanguage: "en",
          durationMs: 60000,
        },
        { automaticLocalProcessing: true },
      );
    await submit(other, "OtherVideo1");
    const video = await submit(owner, "OwnerVideo1");
    let writes = 0;
    const adapter = createPilotWorkerAdapter(
      catalog,
      owner,
      async (action) => {
        writes++;
        return action();
      },
      120,
    );
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 1, running: 0 });
    const scratchRoot = join(root, "scratch");
    const vtt = await readFile(
      new URL("../fixtures/transcripts/auto-word-timed.vtt", import.meta.url),
    );
    const worker = new ClaimingTranscriptionWorker(
      adapter,
      createTranscriptPipelineExecutor({
        scratchRoot,
        publication: adapter,
        captions: {
          discover: async () => [
            {
              id: "english:auto",
              language: "en",
              kind: "automatic",
              translatable: false,
              downloadAccess: "available",
            },
          ],
          acquire: async (videoId, track, scratch) => {
            const path = join(scratch, "captions.vtt");
            await writeFile(path, vtt);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: vtt.length,
              provider: "fixture",
            };
          },
        },
      }),
    );
    expect(await worker.runOnce()).toBe("processed");
    expect(await readdir(scratchRoot)).toEqual([]);
    expect(writes).toBeGreaterThan(5);
    expect(await worker.runOnce()).toBe("idle");
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 0, running: 0 });
    expect(
      (await database.query("SELECT video_id FROM transcript_versions")).rows,
    ).toEqual([{ video_id: video.id }]);
    await submit(owner, "ToolsGone01");
    const missing = new ClaimingTranscriptionWorker(adapter, async () =>
      checkPilotTools({
        ...loadConfig({}),
        captionProvider: "yt-dlp",
        ytDlpPath: join(root, "private-missing-path"),
      }),
    );
    expect(await missing.runOnce()).toBe("failed");
    const failed = (
      await database.query(
        "SELECT * FROM transcription_batch_items WHERE state='failed'",
      )
    ).rows;
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      error_code: "pilot_tool_missing",
      error_retryable: true,
    });
    await submit(owner, "GoneVideo01");
    const unavailable = new ClaimingTranscriptionWorker(
      adapter,
      createTranscriptPipelineExecutor({
        scratchRoot,
        publication: adapter,
        captions: {
          discover: async () => {
            throw new Error("Private stderr: " + root);
          },
          acquire: async () => {
            throw new Error("Unexpected acquisition");
          },
        },
      }),
    );
    expect(await unavailable.runOnce()).toBe("failed");
    const result = await database.query(
      "SELECT error_message, error_retryable FROM transcription_batch_items WHERE error_code='worker_execution_failed'",
    );
    expect(result.rows).toEqual([
      {
        error_message: expect.stringContaining("source availability"),
        error_retryable: true,
      },
    ]);
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(
      (await catalog.claimTranscriptionJob(owner, "local", 120))?.job,
    ).toBeDefined();
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
