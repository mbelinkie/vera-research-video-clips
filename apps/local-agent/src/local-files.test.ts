import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import {
  generateLongProRes,
  probeVideoFixture,
} from "../../../tests/fixtures/media/long-prores.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
  MaxAudioBytes,
  AudioPeakCount,
  AudioWaveformDetailCount,
  decodeAudioWaveformDetail,
  AudioPreviewLimitMs,
  MaxSpeechWavBytes,
  type LibrarySource,
} from "@research-video/contracts";
import {
  LocalFileLocations,
  openLocalDatabase,
  runLocalMigrations,
} from "@research-video/db-local";
import { SpawnMediaCommandRunner } from "@research-video/media";
import { probeReferenceVideo } from "@research-video/media/local-file-video";
import * as referenceVideo from "@research-video/media/local-file-video";
import {
  decodeReferenceAudioFile,
  monoPcmWave,
} from "@research-video/providers/library-audio-media";
import type { LibraryReferenceAudioTranscriber } from "@research-video/providers/library-audio-speech";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../cloud-api/src/app.ts";
import { resolveExportSettings } from "@research-video/export-settings";
import { ClipLibraryExportOperationService } from "./export-storage-preflight.ts";
import { createLocalAgent } from "./app.ts";
import { backfillLocalVideoDimensions } from "./local-video-dimensions-backfill.ts";
import { openOriginal, pickedLocation } from "./local-file-original.ts";
import * as originals from "./local-file-original.ts";
import {
  checkLocalClipOriginal,
  createLocalClipOriginalChecker,
} from "./local-files.ts";

const tools = {
  ffmpeg: process.env.FFMPEG_PATH ?? "ffmpeg",
  ffprobe: process.env.FFPROBE_PATH ?? "ffprobe",
};
const execFileAsync = promisify(execFile);
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const owner = randomUUID();
const viewer = randomUUID();
const outsider = randomUUID();
const auth = (userId: string) => ({
  authorization: `Bearer ${userId}|fixture:${userId}`,
});
const session = { secret: "s".repeat(64), origin: "rvc://app" };
const native = "n".repeat(64);
const desktopHeaders = (id = owner) => ({
  ...auth(id),
  origin: session.origin,
  "x-research-video-session": session.secret,
  "x-research-video-native-action": native,
});
const transcribe = vi.fn(
  async (_id: string, bytes: Buffer, _duration: number) => ({
    audioSha256: digest(bytes),
    language: "en",
    model: "fixture",
    segments: [{ startMs: 18_000, endMs: 19_000, text: "Synthetic cue" }],
  }),
);

const referenceSpeech = vi.fn<LibraryReferenceAudioTranscriber>(
  async (_id, withFile, originalSha256, _duration, signal) => {
    await decodeReferenceAudioFile(withFile, 16_000, tools.ffmpeg, signal);
    return {
      audioSha256: originalSha256,
      language: "en",
      model: "fixture",
      segments: [{ startMs: 18_000, endMs: 19_000, text: "Synthetic cue" }],
    };
  },
);
async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

describe("files registered by reference", () => {
  let scratch: string;
  let database: Awaited<ReturnType<typeof createMigratedCloudTestDatabase>>;
  let cloud: ReturnType<typeof createCloudApi>;
  let agent: ReturnType<typeof createLocalAgent>;
  let local: ReturnType<typeof openLocalDatabase>;
  let project: string;
  let secondProject: string;
  let root: string;
  let video: string;
  let image: string;
  let audio: string;
  const writes: { path: string; body?: string }[] = [];
  const cloudCalls: { method: string; path: string }[] = [];
  let sourceOverride: LibrarySource | undefined;
  const store = new MemoryTranscriptObjectStore();

  const request = (path: string, id = owner) =>
    cloud.inject({ url: project + path, headers: auth(id) });
  const cloudWrite = (path: string, payload: object, id = owner) =>
    cloud.inject({
      method: "POST",
      url: project + path,
      headers: auth(id),
      payload,
    });
  const choose = (path: string, sourceId?: string, userId = owner) =>
    agent.inject({
      method: "POST",
      url: project + "/local-files/native-selection",
      headers: desktopHeaders(userId),
      payload: { path, sourceId },
    });
  const register = async (path: string) => {
    const saved = await choose(path);
    expect(saved.statusCode, saved.body).toBe(200);
    return LibrarySourceSchema.parse(saved.json());
  };

  const fetchCloud: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const { pathname, search } = new URL(req.url);
    const body = await req.text();
    cloudCalls.push({ method: req.method, path: pathname });
    if (req.method === "POST") writes.push({ path: pathname, body });
    const response = await cloud.inject({
      method: req.method as "HEAD" | "GET" | "POST",
      url: pathname + search,
      headers: Object.fromEntries(req.headers),
      ...(body && { payload: body }),
    });
    if (
      response.statusCode === 200 &&
      req.method === "GET" &&
      sourceOverride &&
      pathname === `${project}/sources/${sourceOverride.id}`
    )
      return Response.json(sourceOverride);
    return new Response(
      response.statusCode === 204 || req.method === "HEAD"
        ? null
        : new Uint8Array(response.rawPayload),
      {
        status: response.statusCode,
        headers: {
          "content-type": String(
            response.headers["content-type"] ?? "application/json",
          ),
        },
      },
    );
  };

  function launch(localSpeech = true) {
    return createLocalAgent({
      desktopSession: session,
      desktopNativeActionSecret: native,
      localFiles: {
        cloudOrigin: "https://fixture.invalid",
        tools,
        locations: new LocalFileLocations(local),
        ...(localSpeech && {
          transcribe,
          transcribeReference: referenceSpeech,
        }),
        fetch: fetchCloud,
      },
    });
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "research-reference-test-"));
    root = join(scratch, "owner-only-locator");
    await mkdir(root);
    video = join(root, "Example video.mp4");
    image = join(root, "Example image.png");
    audio = join(root, "Example audio.wav");
    await copyFile(
      fileURLToPath(
        new URL(
          "../../../tests/fixtures/media/synthetic-32s.mp4",
          import.meta.url,
        ),
      ),
      video,
    );
    await sharp({
      create: { width: 480, height: 240, channels: 3, background: "purple" },
    })
      .png()
      .toFile(image);
    // An already-low-resolution original must still yield a distinct derivative.
    const pcm = Buffer.alloc(16_000);
    for (let i = 0; i < 8_000; i++)
      pcm.writeInt16LE(Math.round(1800 * Math.sin(i / 4)), i * 2);
    await writeFile(audio, monoPcmWave(pcm, 8_000));
    database = await createMigratedCloudTestDatabase();
    cloud = createCloudApi({
      catalog: new SharedProjectCatalog(database, store),
      authenticate: authenticateDevBearer,
    });
    local = openLocalDatabase(join(scratch, "locations.sqlite"));
    runLocalMigrations(local);
    agent = launch();
    for (const id of [owner, viewer, outsider]) {
      expect(
        (
          await cloud.inject({
            method: "POST",
            url: "/api/session/register",
            headers: auth(id),
            payload: {
              displayName: `Fixture ${id.slice(0, 8)}`,
            },
          })
        ).statusCode,
      ).toBe(200);
    }
    for (const name of ["Local file project", "Other project"]) {
      const made = await cloud.inject({
        method: "POST",
        url: "/api/projects",
        headers: auth(owner),
        payload: { name },
      });
      expect(made.statusCode, made.body).toBe(201);
      const path = `/api/projects/${made.json<{ id: string }>().id}`;
      if (name === "Local file project") project = path;
      else secondProject = path;
    }
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(owner)),
      fixtureHttpRequest(cloud, auth(viewer)),
      project,
      "viewer",
    );
  }, 30_000);

  afterAll(async () => {
    await agent?.close();
    local?.close();
    await cloud?.close();
    await database?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it("publishes only small verified derivatives for a member and rejects unauthorized or corrupted reads", async () => {
    const denied = await agent.inject({
      method: "POST",
      url: project + "/local-files/native-selection",
      headers: {
        ...desktopHeaders(),
        "x-research-video-native-action": "wrong",
      },
      payload: { path: image },
    });
    expect(denied.statusCode).toBe(401);
    expect((await choose(image, undefined, viewer)).statusCode).toBe(403);
    expect(writes).toEqual([]);
    const sources: LibrarySource[] = [];
    for (const [path, kind, format] of [
      [video, "local_video", "mp4"],
      [image, "image", "png"],
      [audio, "audio", "wav"],
    ] as const) {
      const original = await readFile(path);
      const source = await register(path);
      sources.push(source);
      expect(source).toMatchObject({
        kind,
        details: {
          localFile: {
            format,
            sha256: digest(original),
            byteSize: original.length,
          },
        },
      });
      const forViewer = await request("/sources/" + source.id, viewer);
      expect(forViewer.statusCode, forViewer.body).toBe(200);
      expect(forViewer.body).not.toContain(root);
      expect(forViewer.json()).toEqual(source);
      const sent = writes.at(-1)?.body ?? "";
      expect(sent).not.toContain(root);
      expect(sent).not.toContain(original.toString("base64"));
    }

    const [videoSource, imageSource, audioSource] = sources as [
      LibrarySource,
      LibrarySource,
      LibrarySource,
    ];
    expect((await register(image)).id).toBe(imageSource.id);
    expect(
      (
        await request(`/items?kind=still&sourceId=${imageSource.id}`, viewer)
      ).json(),
    ).toMatchObject([{ sourceId: imageSource.id, kind: "still" }]);
    const objectKeys = await store.list("projects/");
    expect(objectKeys).toHaveLength(4);
    expect(
      objectKeys.every(
        (key) =>
          !key.includes("original") && !key.includes("owner-only-locator"),
      ),
    ).toBe(true);

    for (const source of [videoSource, imageSource]) {
      const thumbnail = await request(
        `/local-files/${source.id}/thumbnail`,
        viewer,
      );
      expect(thumbnail.statusCode, thumbnail.body).toBe(200);
      expect(thumbnail.headers["content-type"]).toBe("image/webp");
      const dimensions = await sharp(thumbnail.rawPayload).metadata();
      expect(dimensions.width).toBeLessThanOrEqual(320);
    }
    const videoPath = `/local-files/${videoSource.id}/preview`;
    const preview = await request(videoPath, viewer);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.headers["content-type"]).toBe("video/mp4");
    const previewPath = join(scratch, "shared-preview.mp4");
    await writeFile(previewPath, preview.rawPayload);
    const fd = await open(previewPath);
    try {
      const info = await probeReferenceVideo(fd.fd, tools);
      expect(info).toMatchObject({ width: 320, height: 180 });
      expect(info.durationMs).toBeGreaterThan(13_000);
      expect(info.durationMs).toBeLessThanOrEqual(15_000);
      expect(info.streams.map(({ codec_name }) => codec_name)).toEqual([
        "h264",
        "aac",
      ]);
    } finally {
      await fd.close();
    }
    const manifest = await request(`/audio/${audioSource.id}`, viewer);
    expect(manifest.json()).toMatchObject({
      durationMs: 1000,
      playbackDurationMs: 1000,
      peaks: expect.any(Array),
    });
    const listen = await request(`/audio/${audioSource.id}/playback`, viewer);
    expect(listen.statusCode).toBe(200);
    expect(listen.rawPayload.toString("ascii", 0, 4)).toBe("RIFF");
    expect(digest(listen.rawPayload)).not.toBe(digest(await readFile(audio)));
    expect((await request(videoPath, outsider)).statusCode).toBe(403);
    expect(
      (
        await cloud.inject({
          url: secondProject + videoPath,
          headers: auth(owner),
        })
      ).statusCode,
    ).toBe(404);
    expect((await cloudWrite("/local-files", {}, viewer)).statusCode).toBe(403);
    expect(
      (
        await cloudWrite("/sources", {
          kind: "image",
          details: imageSource.details,
        })
      ).statusCode,
    ).toBe(409);
    const videoUpload = JSON.parse(
      writes.find(({ body }) => body?.includes('"kind":"local_video"'))!.body!,
    );
    expect(
      (
        await cloudWrite("/local-files", {
          ...videoUpload,
          preview: (await readFile(video)).toString("base64"),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await cloudWrite("/local-files", { ...videoUpload, original: "AAAA" }))
        .statusCode,
    ).toBe(400);

    const pinnedKey = objectKeys.find((key) =>
      key.includes(`/${videoSource.id}/preview/`),
    )!;
    const pinned = (await store.get(pinnedKey))!;
    const unrelated = Buffer.from("later untrusted object");
    await store.put({
      key: pinnedKey,
      contentType: "video/mp4",
      sha256: digest(unrelated),
      bytes: unrelated,
    });
    expect(
      (await request(videoPath, viewer)).rawPayload.equals(preview.rawPayload),
    ).toBe(true);
    const corruptBytes = Buffer.from(pinned.bytes);
    corruptBytes[0] = (corruptBytes[0] ?? 0) ^ 1;
    const readBounded = vi
      .spyOn(store, "getBounded")
      .mockResolvedValueOnce({ ...pinned, bytes: corruptBytes });
    expect((await request(videoPath, viewer)).statusCode).toBe(503);
    readBounded.mockRestore();
    await store.deleteVersion(pinnedKey, pinned.versionId);
    expect((await request(videoPath, viewer)).statusCode).toBe(503);
  }, 45_000);

  it("registers anamorphic display dimensions and shares square-pixel derivatives with another member", async () => {
    const path = join(root, "Anamorphic video.mp4");
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=720x480:rate=10",
      "-vf",
      "setsar=32/27",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      path,
    ]);
    // Inspect the actual files, independently of the production display probe.
    const rawVideoStreams = async (file: string) => {
      const { stdout } = await execFileAsync(tools.ffprobe, [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,width,height,sample_aspect_ratio",
        "-of",
        "json",
        file,
      ]);
      return JSON.parse(stdout).streams;
    };
    expect(await rawVideoStreams(path)).toEqual([
      {
        codec_name: "h264",
        width: 720,
        height: 480,
        sample_aspect_ratio: "32:27",
      },
    ]);
    const source = await register(path);
    expect(source).toMatchObject({
      kind: "local_video",
      details: { width: 853, height: 480, durationMs: 1000 },
    });
    const shared = await request("/sources/" + source.id, viewer);
    expect(shared.statusCode, shared.body).toBe(200);
    expect(LibrarySourceSchema.parse(shared.json())).toEqual(source);
    const file = `/local-files/${source.id}`;

    const thumbnail = await request(file + "/thumbnail", viewer);
    expect(thumbnail.statusCode, thumbnail.body).toBe(200);
    expect(thumbnail.headers["content-type"]).toBe("image/webp");
    expect(await sharp(thumbnail.rawPayload).metadata()).toMatchObject({
      format: "webp",
      width: 320,
      height: 180,
    });

    const preview = await request(file + "/preview", viewer);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.headers["content-type"]).toBe("video/mp4");
    const previewPath = join(scratch, "shared-anamorphic-preview.mp4");
    await writeFile(previewPath, preview.rawPayload);
    expect(await rawVideoStreams(previewPath)).toEqual([
      {
        codec_name: "h264",
        width: 320,
        height: 180,
        sample_aspect_ratio: "1:1",
      },
    ]);
  }, 45_000);

  it("repairs only verified historical video geometry and leaves derivatives and related rows intact", async () => {
    const made = await cloud.inject({
      method: "POST",
      url: "/api/projects",
      headers: auth(owner),
      payload: { name: "Dimension backfill fixture" },
    });
    expect(made.statusCode, made.body).toBe(201);
    const projectId = made.json<{ id: string }>().id;
    const base = `/api/projects/${projectId}`;
    const registerHere = async (path: string) => {
      const response = await agent.inject({
        method: "POST",
        url: base + "/local-files/native-selection",
        headers: desktopHeaders(),
        payload: { path },
      });
      expect(response.statusCode, response.body).toBe(200);
      return LibrarySourceSchema.parse(response.json());
    };
    const fixture = async (name: string, color: string, rotate = false) => {
      const path = join(root, name + ".mp4");
      const input = rotate ? join(scratch, name + "-unrotated.mp4") : path;
      await execFileAsync(tools.ffmpeg, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=${color}:size=720x480:rate=10`,
        "-vf",
        "setsar=32/27",
        "-t",
        "1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        input,
      ]);
      if (rotate)
        await execFileAsync(tools.ffmpeg, [
          "-v",
          "error",
          "-display_rotation",
          "90",
          "-i",
          input,
          "-c",
          "copy",
          path,
        ]);
      return { path, source: await registerHere(path) };
    };
    const stale = await fixture("Stale SAR", "red");
    const correct = await fixture("Correct SAR", "blue");
    const rotated = await fixture("Rotated SAR", "yellow", true);
    const missing = await fixture("Missing SAR", "green");
    const replaced = await fixture("Replaced SAR", "purple");
    for (const { source } of [stale, missing, replaced, rotated]) {
      await database.query(
        "UPDATE library_sources SET details=details || $3::jsonb WHERE project_id=$1 AND id=$2",
        [
          projectId,
          source.id,
          JSON.stringify(
            source.id === rotated.source.id
              ? { width: 480, height: 720 }
              : { width: 720, height: 480 },
          ),
        ],
      );
    }
    await database.query(
      "UPDATE library_sources SET hidden_at=now(),hidden_by=$3 WHERE project_id=$1 AND id=$2",
      [projectId, stale.source.id, owner],
    );
    await rm(missing.path);
    const bad = await readFile(replaced.path);
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
    await writeFile(replaced.path, bad);
    const clip = await cloud.inject({
      method: "POST",
      url: base + "/items",
      headers: auth(owner),
      payload: {
        kind: "clip",
        sourceId: stale.source.id,
        content: { startMs: 0, endMs: 500 },
        topics: ["Fixture"],
        notes: "Keep this",
      },
    });
    expect(clip.statusCode, clip.body).toBe(201);
    const originalBytes = await readFile(stale.path);
    await database.query(
      "INSERT INTO library_local_video_transcripts (project_id,source_id,transcript) VALUES ($1,$2,$3)",
      [
        projectId,
        stale.source.id,
        JSON.stringify({
          original: {
            sha256: digest(originalBytes),
            byteSize: originalBytes.length,
          },
          timingPrecision: "cue",
          language: "en",
          model: "fixture",
          segments: [{ startMs: 0, endMs: 500, text: "Keep this cue" }],
        }),
      ],
    );
    const locators = () =>
      local
        .prepare(
          "SELECT * FROM local_file_locations WHERE project_id=? ORDER BY source_id,user_id",
        )
        .all(projectId);
    const others = async () =>
      (
        await database.query(
          "SELECT * FROM library_sources WHERE project_id<>$1 ORDER BY project_id,id",
          [projectId],
        )
      ).rows;
    const raw = async () =>
      (
        await database.query<Record<string, unknown>>(
          "SELECT * FROM library_sources WHERE project_id=$1 ORDER BY id",
          [projectId],
        )
      ).rows;
    const related = async () =>
      Promise.all([
        database.query(
          "SELECT * FROM library_items WHERE project_id=$1 ORDER BY id",
          [projectId],
        ),
        database.query(
          "SELECT * FROM library_local_file_assets WHERE project_id=$1 ORDER BY source_id,role",
          [projectId],
        ),
        database.query(
          "SELECT * FROM library_local_video_transcripts WHERE project_id=$1 ORDER BY source_id",
          [projectId],
        ),
      ]).then((results) => results.map((result) => result.rows));
    const bytes = async () =>
      Promise.all(
        (await store.list("")).map(async (key) => {
          const object = (await store.get(key))!;
          return {
            key,
            versionId: object.versionId,
            sha256: digest(object.bytes),
          };
        }),
      );
    const before = await raw();
    const beforeRelated = await related();
    const beforeBytes = await bytes();
    const beforeLocators = locators();
    const beforeOthers = await others();
    const beforeWrites = writes.length;
    const run = (apply: boolean) =>
      backfillLocalVideoDimensions(
        {
          projectId,
          authorization: auth(owner).authorization,
          apply,
          signal: new AbortController().signal,
        },
        {
          cloudOrigin: "https://fixture.invalid",
          locations: new LocalFileLocations(local),
          tools,
          fetch: fetchCloud,
        },
      );
    const statuses = (results: Awaited<ReturnType<typeof run>>) =>
      Object.fromEntries(
        results.map(({ sourceId, status }) => [sourceId, status]),
      );
    const expected = {
      [stale.source.id]: "would_update",
      [rotated.source.id]: "would_update",
      [correct.source.id]: "unchanged",
      [missing.source.id]: "relink_required",
      [replaced.source.id]: "relink_required",
    };
    expect(statuses(await run(false))).toEqual(expected);
    expect(await raw()).toEqual(before);
    expect(writes).toHaveLength(beforeWrites);
    expect(statuses(await run(true))).toEqual({
      ...expected,
      [stale.source.id]: "updated",
      [rotated.source.id]: "updated",
    });
    const after = await raw();
    expect(after).toEqual(
      before.map((row) => {
        if (row.id !== stale.source.id && row.id !== rotated.source.id)
          return row;
        return {
          ...row,
          version: Number(row.version) + 1,
          details: {
            ...(row.details as object),
            ...(row.id === stale.source.id
              ? { width: 853, height: 480 }
              : { width: 480, height: 853 }),
          },
        };
      }),
    );
    expect(
      writes
        .slice(beforeWrites)
        .map((write) => write.path)
        .sort(),
    ).toEqual(
      [stale, rotated]
        .map(
          ({ source }) =>
            base + "/local-files/" + source.id + "/display-dimensions",
        )
        .sort(),
    );
    expect(statuses(await run(true))).toEqual({
      ...expected,
      [stale.source.id]: "unchanged",
      [rotated.source.id]: "unchanged",
    });
    expect(await raw()).toEqual(after);
    expect(writes).toHaveLength(beforeWrites + 2);
    expect(await related()).toEqual(beforeRelated);
    expect(await bytes()).toEqual(beforeBytes);
    expect(locators()).toEqual(beforeLocators);
    expect(await others()).toEqual(beforeOthers);
    expect(await readFile(stale.path)).toEqual(originalBytes);
  }, 90_000);

  it("keeps in/out, Topics and transcript identity through a move and rejects a different original", async () => {
    const path = join(root, "Log this video.mp4");
    await copyFile(video, path);
    // Give this fixture a distinct identity so the previous import cannot be a replay.
    const bytes = Buffer.concat([
      await readFile(path),
      Buffer.from("fixture padding"),
    ]);
    await writeFile(path, bytes);
    const source = await register(path);
    const file = `/local-files/${source.id}`;
    const original = () =>
      agent.inject({
        url: project + file + "/original",
        headers: { ...desktopHeaders(), range: "bytes=10-39" },
      });
    const availability = (userId = owner) =>
      agent.inject({
        url: project + file + "/availability",
        headers: desktopHeaders(userId),
      });
    expect((await availability()).json()).toEqual({ status: "available" });
    expect((await availability(viewer)).json()).toEqual({
      status: "relink_required",
    });
    const played = await original();
    expect(played.statusCode).toBe(206);
    expect(played.headers["content-range"]).toBe(`bytes 10-39/${bytes.length}`);
    expect(played.rawPayload.equals(bytes.subarray(10, 40))).toBe(true);

    const item = {
      kind: "clip",
      sourceId: source.id,
      content: { startMs: 18_000, endMs: 19_000, title: "Saved trim" },
      topics: ["Fixture topic"],
      notes: "A local note",
    };
    const excerpt = {
      ...item,
      content: {
        ...item.content,
        text: "Synthetic cue",
        transcriptSelection: {
          timingPrecision: "cue",
          startMs: 18_000,
          endMs: 19_000,
        },
      },
    };
    expect((await cloudWrite("/items", excerpt)).statusCode).toBe(409);
    const saved = await cloudWrite("/items", item);
    expect(saved.statusCode, saved.body).toBe(201);
    const clip = LibraryItemSchema.parse(saved.json());
    expect(
      (
        await cloudWrite("/items", {
          ...item,
          content: { ...item.content, endMs: 33_000 },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await cloud.inject({
          method: "PATCH",
          url: project + "/items/" + clip.id,
          headers: auth(owner),
          payload: {
            expectedVersion: clip.version,
            content: { ...clip.content, endMs: 33_000 },
          },
        })
      ).statusCode,
    ).toBe(409);

    const transcriptUrl = project + file + "/transcript";
    await agent.close();
    agent = launch(false);
    expect(
      (
        await agent.inject({
          method: "POST",
          url: transcriptUrl,
          headers: desktopHeaders(),
        })
      ).statusCode,
    ).toBe(503);
    expect((await request(file + "/transcript", viewer)).json()).toEqual({
      transcript: null,
    });
    await agent.close();
    agent = launch();
    const speech = await agent.inject({
      method: "POST",
      url: transcriptUrl,
      headers: desktopHeaders(),
    });
    expect(speech.statusCode, speech.body).toBe(200);
    expect(speech.json()).toMatchObject({
      timingPrecision: "cue",
      original: { sha256: digest(bytes), byteSize: bytes.length },
    });
    expect(transcribe).toHaveBeenCalledOnce();
    expect(transcribe.mock.calls[0]?.[1].toString("ascii", 0, 4)).toBe("RIFF");
    expect(transcribe.mock.calls[0]?.[2]).toBe(32_000);
    const cueClip = await cloudWrite("/items", excerpt);
    expect(cueClip.statusCode, cueClip.body).toBe(201);
    expect(cueClip.json()).toMatchObject({ content: excerpt.content });
    const spoofedClip = await cloudWrite("/items", {
      ...excerpt,
      content: { ...excerpt.content, text: "Unrelated submitted excerpt" },
    });
    expect(spoofedClip.statusCode, spoofedClip.body).toBe(201);
    const spoofed = LibraryItemSchema.parse(spoofedClip.json());
    expect(spoofed.content).toEqual(excerpt.content);
    const honest = LibraryItemSchema.parse(cueClip.json());
    expect((await request("/items/" + honest.id, viewer)).json()).toEqual(
      cueClip.json(),
    );
    // PATCH an independently honest clip; a correct CREATE cannot mask a
    // missing canonicalization step at the update boundary.
    const spoofedPatch = await cloud.inject({
      method: "PATCH",
      url: project + "/items/" + honest.id,
      headers: auth(owner),
      payload: {
        expectedVersion: honest.version,
        content: { ...excerpt.content, text: "Unrelated edited excerpt" },
      },
    });
    expect(spoofedPatch.statusCode, spoofedPatch.body).toBe(200);
    const edited = LibraryItemSchema.parse(spoofedPatch.json());
    expect(edited).toMatchObject({
      id: honest.id,
      version: honest.version + 1,
      content: excerpt.content,
    });
    expect(
      (
        await agent.inject({
          method: "POST",
          url: transcriptUrl,
          headers: desktopHeaders(),
        })
      ).json(),
    ).toEqual(speech.json());
    expect(transcribe).toHaveBeenCalledOnce();

    const moved = join(scratch, "Renamed original.mov");
    await rename(path, moved);
    expect((await availability()).json()).toEqual({
      status: "relink_required",
    });
    expect((await original()).statusCode).toBe(409);
    expect((await request(file + "/preview", viewer)).statusCode).toBe(200);
    const replaced = Buffer.from(bytes);
    replaced[replaced.length - 1] = 0;
    await writeFile(path, replaced);
    const wrong = await choose(path, source.id);
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({
      error: { message: expect.stringContaining("does not match") },
    });
    expect(wrong.body).not.toContain(root);
    expect((await availability()).json()).toEqual({
      status: "relink_required",
    });
    expect((await choose(moved, source.id, viewer)).statusCode).toBe(403);
    expect((await choose(moved, source.id)).json()).toEqual(source);
    await agent.close();
    local.close();
    local = openLocalDatabase(join(scratch, "locations.sqlite"));
    agent = launch();
    expect((await availability()).json()).toEqual({ status: "available" });
    expect((await original()).rawPayload.equals(bytes.subarray(10, 40))).toBe(
      true,
    );
    expect((await request("/items/" + clip.id, viewer)).json()).toEqual(clip);
    expect((await request("/items/" + honest.id, viewer)).json()).toEqual(
      spoofedPatch.json(),
    );
    expect((await request("/items/" + spoofed.id, viewer)).json()).toEqual(
      spoofedClip.json(),
    );
    expect((await request(file + "/transcript", viewer)).json()).toEqual({
      transcript: speech.json(),
    });
  }, 45_000);

  it("checks a logged local clip's verified original, requiring relink for a missing viewer locator or changed file", async () => {
    const path = join(root, "Clip original check.mp4");
    const bytes = Buffer.concat([
      await readFile(video),
      Buffer.from("clip original check fixture"),
    ]);
    await writeFile(path, bytes);
    const source = await register(path);
    const saved = await cloudWrite("/items", {
      kind: "clip",
      sourceId: source.id,
      content: { startMs: 18_000, endMs: 19_000, title: "Original check" },
      topics: [],
      notes: "",
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const clip = LibraryItemSchema.parse(saved.json());
    expect(clip.id).not.toBe(source.id);
    const unexpectedSubmit = async (): Promise<never> => {
      throw new Error("unexpected submission");
    };
    const service = new ClipLibraryExportOperationService({
      async getClip({ projectId, clipId, authorization }) {
        const response = await cloud.inject({
          method: "GET",
          url: `/api/projects/${projectId}/clips/${clipId}`,
          headers: { authorization },
        });
        if (response.statusCode !== 200)
          throw Object.assign(new Error("Candidate lookup failed"), {
            statusCode: response.statusCode,
          });
        return response.json();
      },
      checkLocalClipOriginal: createLocalClipOriginalChecker({
        cloudOrigin: "https://fixture.invalid",
        locations: new LocalFileLocations(local),
        fetch: fetchCloud,
      }),
      previewSettings: async ({ sourceLanguageClass }) =>
        resolveExportSettings({
          context: "logged",
          sourceLanguageClass,
          useApplicationDefault: true,
          resolvedAt: new Date().toISOString(),
        }),
      capacity: {
        availableBytes: async () => Number.MAX_SAFE_INTEGER,
        activeCheckpointReserveBytes: async () => 0,
      },
      createIndividual: unexpectedSubmit,
      createBatch: unexpectedSubmit,
    });
    const app = createLocalAgent({
      prepareAuthoringExport: (input) =>
        service.prepare({ ...input, requestOrigin: "authoring_build" }),
    });
    const check = async (userId = owner) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/authoring/projects/${clip.projectId}/export-preflight`,
        headers: auth(userId),
        payload: {
          clipIds: [clip.id],
          settingsSelection: { base: "application_default", overrides: {} },
        },
      });
      expect(response.body).not.toContain(root);
      return { status: response.statusCode, body: response.json() };
    };
    const ready = {
      status: 200,
      body: {
        decision: "ready",
        items: [{ clipId: clip.id, sourceLanguageClass: "unknown" }],
      },
    };
    const relink = {
      status: 409,
      body: { error: { code: "local_original_relink_required" } },
    };
    try {
      expect(await check()).toMatchObject(ready);
      expect(await check(viewer)).toMatchObject(relink);
      expect(await check(outsider)).toMatchObject({ status: 403 });
      const moved = join(scratch, "Moved clip original.mp4");
      await rename(path, moved);
      expect(await check()).toMatchObject(relink);
      const replacement = Buffer.from(bytes);
      replacement[replacement.length - 1] = bytes[bytes.length - 1]! ^ 1;
      await writeFile(path, replacement);
      expect(await check()).toMatchObject(relink);
      const relinked = await choose(moved, source.id);
      expect(relinked.statusCode, relinked.body).toBe(200);
      expect(await check()).toMatchObject(ready);
      await rm(moved);
      expect(await check()).toMatchObject(relink);
    } finally {
      await app.close();
    }
  }, 45_000);

  describe("clip original classification and ownership", () => {
    afterEach(() => vi.restoreAllMocks());

    function fixture(bytes = Buffer.from("verified clip original fixture")) {
      const projectId = randomUUID();
      const clipId = randomUUID();
      const sourceId = randomUUID();
      const timestamp = "2026-01-01T00:00:00Z";
      const item = LibraryItemSchema.parse({
        id: clipId,
        projectId,
        sourceId,
        kind: "clip",
        content: { startMs: 0, endMs: 1000 },
        createdBy: owner,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
        notes: "",
        topics: [],
      });
      const identity = {
        sha256: digest(bytes),
        byteSize: bytes.length,
        format: "mp4" as const,
      };
      const source = LibrarySourceSchema.parse({
        id: sourceId,
        projectId,
        kind: "local_video",
        bibliography: {},
        details: { localFile: identity, durationMs: 1000 },
        version: 1,
      });
      const controller = new AbortController();
      const input: Parameters<typeof checkLocalClipOriginal>[0] = {
        projectId,
        clipId,
        userId: viewer,
        signal: controller.signal,
      };
      const authorization = auth(viewer).authorization;
      const itemPath = `/api/projects/${projectId}/items/${clipId}`;
      const sourcePath = `/api/projects/${projectId}/sources/${sourceId}`;
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockRejectedValue(new Error("Unexpected cloud read"));
      const locations = new LocalFileLocations(local);
      const get = vi.spyOn(locations, "get");
      const realResolve = originals.resolveOriginal;
      const resolve = vi
        .spyOn(originals, "resolveOriginal")
        .mockRejectedValue(new Error("Unexpected original resolution"));
      const dependencies = {
        cloudOrigin: "https://fixture.invalid",
        authorization,
        fetch,
        locations,
      };
      const check = () => checkLocalClipOriginal(input, dependencies);
      const reply = (value: unknown) =>
        fetch.mockResolvedValueOnce(Response.json(value));
      const fail = (status: number) =>
        fetch.mockResolvedValueOnce(new Response(null, { status }));
      function expectReads(paths: string[]) {
        expect(fetch).toHaveBeenCalledTimes(paths.length);
        for (const [index, path] of paths.entries()) {
          const [url, init] = fetch.mock.calls[index]!;
          const req = new Request(url, init);
          expect(req.url).toBe(dependencies.cloudOrigin + path);
          expect(req.method).toBe("GET");
          expect(req.headers.get("authorization")).toBe(authorization);
          expect(req.redirect).toBe("error");
        }
      }
      function expectNoOriginal(paths: string[]) {
        expectReads(paths);
        expect(get).not.toHaveBeenCalled();
        expect(resolve).not.toHaveBeenCalled();
      }
      return {
        input,
        item,
        source,
        identity,
        bytes,
        controller,
        itemPath,
        sourcePath,
        fetch,
        locations,
        get,
        resolve,
        realResolve,
        dependencies,
        check,
        reply,
        fail,
        expectReads,
        expectNoOriginal,
      };
    }

    it("binds the export classifier to the authenticated profile, not the clip creator or bearer contents", async () => {
      const f = fixture();
      const profileId = randomUUID();
      const input = {
        projectId: f.input.projectId,
        clipId: f.input.clipId,
        authorization: f.dependencies.authorization,
        signal: f.input.signal,
      };
      const classify = createLocalClipOriginalChecker(f.dependencies);
      const path = join(root, `profile-${input.clipId}.mp4`);
      await writeFile(path, f.bytes);
      const location = await pickedLocation(path);
      const key = {
        userId: profileId,
        projectId: input.projectId,
        sourceId: f.item.sourceId,
      };
      expect(f.locations.save({ ...key, userId: owner }, location)).toBe(true);
      expect(f.locations.save({ ...key, userId: viewer }, location)).toBe(true);
      f.resolve.mockImplementation(f.realResolve);

      f.reply({ id: profileId });
      f.reply(f.item);
      f.reply(f.source);
      expect(await classify(input)).toEqual({ kind: "relink_required" });
      expect(f.get).toHaveBeenCalledExactlyOnceWith(key);
      f.expectReads(["/api/session/profile", f.itemPath, f.sourcePath]);

      f.fetch.mockClear();
      f.get.mockClear();
      expect(f.locations.save(key, location)).toBe(true);
      f.reply({ id: profileId });
      f.reply(f.item);
      f.reply(f.source);
      expect(await classify(input)).toMatchObject({
        kind: "available",
        sourceId: key.sourceId,
        sha256: f.identity.sha256,
      });
      expect(f.get).toHaveBeenCalledExactlyOnceWith(key);
      f.expectReads(["/api/session/profile", f.itemPath, f.sourcePath]);
    });

    it("propagates caller cancellation during the authenticated profile read", async () => {
      const f = fixture();
      const reason = new Error("profile caller disconnected");
      f.fetch.mockImplementationOnce(async (_url, init) => {
        expect(init?.signal?.aborted).toBe(false);
        f.controller.abort(reason);
        expect(init?.signal?.reason).toBe(reason);
        // Even a transport that ignores cancellation must not start catalog work.
        return Response.json({ id: viewer });
      });
      await expect(
        createLocalClipOriginalChecker(f.dependencies)({
          projectId: f.input.projectId,
          clipId: f.input.clipId,
          authorization: f.dependencies.authorization,
          signal: f.input.signal,
        }),
      ).rejects.toBe(reason);
      f.expectNoOriginal(["/api/session/profile"]);
    });

    it.each(["clip_library", "authoring_build"] as const)(
      "#499 stops a cold original read on real socket disconnect in %s preflight",
      async (requestOrigin) => {
        const f = fixture(Buffer.alloc(4 * 1024 * 1024 + 7, 0x69));
        const path = join(root, `socket-${f.item.id}.mp4`);
        await writeFile(path, f.bytes);
        const location = await pickedLocation(path);
        expect(
          f.locations.save(
            {
              userId: viewer,
              projectId: f.input.projectId,
              sourceId: f.item.sourceId,
            },
            location,
          ),
        ).toBe(true);
        const classify = createLocalClipOriginalChecker(f.dependencies);
        const checker = vi.fn(classify);
        const preview = vi.fn(async () =>
          resolveExportSettings({
            context: "logged",
            sourceLanguageClass: "unknown",
            useApplicationDefault: true,
            resolvedAt: new Date().toISOString(),
          }),
        );
        const capacity = {
          availableBytes: vi.fn(async () => Number.MAX_SAFE_INTEGER),
          activeCheckpointReserveBytes: vi.fn(async () => 0),
        };
        const unexpectedSubmit = vi.fn(async (): Promise<never> => {
          throw new Error("unexpected submission");
        });
        const candidateError = Object.assign(new Error("candidate not found"), {
          statusCode: 404,
        });
        const service = new ClipLibraryExportOperationService({
          getClip: async () => {
            throw candidateError;
          },
          checkLocalClipOriginal: checker,
          previewSettings: preview,
          capacity,
          createIndividual: unexpectedSubmit,
          createBatch: unexpectedSubmit,
        });
        let signal: AbortSignal | undefined;
        let settlement: Promise<unknown> | undefined;
        type PrepareInput = Parameters<typeof service.prepare>[0];
        const prepare = (input: PrepareInput) => {
          signal = input.signal;
          const result = service.prepare({ ...input, requestOrigin });
          settlement = result.then(
            (value) => value,
            (error) => error,
          );
          return result;
        };
        const server = createLocalAgent({
          prepareClipLibraryExport: prepare,
          prepareAuthoringExport: prepare,
        });
        let disconnect!: () => void;
        const disconnected = new Promise<void>((resolve) => {
          disconnect = resolve;
        });
        server.addHook("onRequest", (_request, reply, done) => {
          reply.raw.once("close", disconnect);
          done();
        });
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const allowRead = new Promise<void>((resolve) => {
          release = resolve;
        });
        type OpenedFile = Awaited<ReturnType<typeof openOriginal>>["file"];
        const handles = new Map<
          OpenedFile,
          { reads: number; close: ReturnType<typeof vi.spyOn> }
        >();
        // Instrument only handles opened by this request's real resolver.
        f.resolve.mockImplementation((location, expected, requestSignal) =>
          f.realResolve(location, expected, requestSignal, async (chosen) => {
            const original = await openOriginal(chosen);
            const file = original.file;
            const actualRead = file.read.bind(file);
            const record = { reads: 0, close: vi.spyOn(file, "close") };
            handles.set(file, record);
            vi.spyOn(file, "read").mockImplementation((async (
              buffer: Buffer,
              offset: number,
              length: number,
              position: number,
            ) => {
              record.reads++;
              const result = await actualRead(buffer, offset, length, position);
              if (handles.size === 1 && record.reads === 1) {
                enter();
                await allowRead;
              }
              return result;
            }) as typeof file.read);
            return original;
          }),
        );
        const controller = new AbortController();
        let client: Promise<Response | unknown> | undefined;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const timeLimit = new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error("socket regression deadline")),
            15_000,
          );
        });
        // The deadline is raced at each awaited stage and cleared on exit.
        void timeLimit.catch(() => undefined);
        const bounded = <T>(promise: Promise<T>) =>
          Promise.race([promise, timeLimit]);
        const queueCloud = () => {
          f.reply({ id: viewer });
          f.reply(f.item);
          f.reply(f.source);
        };
        try {
          const address = await server.listen({ host: "127.0.0.1", port: 0 });
          const url =
            address +
            (requestOrigin === "clip_library"
              ? `/api/projects/${f.input.projectId}/clip-library/export-preflight`
              : `/api/authoring/projects/${f.input.projectId}/export-preflight`);
          const options = {
            method: "POST",
            headers: { ...auth(viewer), "content-type": "application/json" },
            body: JSON.stringify({
              clipIds: [f.input.clipId],
              settingsSelection: { base: "application_default", overrides: {} },
            }),
          };
          queueCloud();
          client = fetch(url, { ...options, signal: controller.signal }).catch(
            (error) => error,
          );
          await bounded(
            Promise.race([
              entered,
              client.then(() => {
                throw new Error("client completed before first file read");
              }),
            ]),
          );
          expect(signal?.aborted).toBe(false);
          const [file, record] = [...handles.entries()][0]!;
          expect(file.fd).toBeGreaterThanOrEqual(0);
          expect(record.reads).toBe(1);
          expect(checker.mock.calls[0]![0].signal).toBe(signal);
          expect(f.resolve.mock.calls[0]![2]).toBe(signal);
          controller.abort();
          await bounded(disconnected);
          // Capture cancellation while the real read is still gated.
          const abortedWhileReading = signal?.aborted;
          expect(record.close).not.toHaveBeenCalled();
          release();
          const outcome = await bounded(settlement!);
          expect(abortedWhileReading).toBe(true);
          expect(outcome).toBe(signal?.reason);
          expect(outcome).not.toBeInstanceOf(originals.OriginalUnavailable);
          expect(record.reads).toBe(1);
          expect(record.close).toHaveBeenCalledTimes(1);
          expect(file.fd).toBe(-1);
          expect(preview).not.toHaveBeenCalled();
          expect(capacity.availableBytes).not.toHaveBeenCalled();
          expect(capacity.activeCheckpointReserveBytes).not.toHaveBeenCalled();
          expect(unexpectedSubmit).not.toHaveBeenCalled();
          expect(await bounded(client)).toMatchObject({ name: "AbortError" });

          // Retry the same stat identity: a partial digest must never be cached.
          queueCloud();
          const retry = await bounded(fetch(url, options));
          expect(retry.status).toBe(
            requestOrigin === "authoring_build" ? 200 : 404,
          );
          if (requestOrigin === "authoring_build")
            expect(await retry.json()).toMatchObject({
              decision: "ready",
              items: [{ clipId: f.item.id, sourceLanguageClass: "unknown" }],
            });
          else await retry.arrayBuffer();
          expect(handles.size).toBe(2);
          const [retryFile, retryRecord] = [...handles.entries()][1]!;
          expect(retryRecord.reads).toBe(5);
          expect(retryRecord.close).toHaveBeenCalledTimes(1);
          expect(retryFile.fd).toBe(-1);
          expect(checker.mock.calls[1]![0].signal).not.toBe(
            checker.mock.calls[0]![0].signal,
          );
          expect(unexpectedSubmit).not.toHaveBeenCalled();
          f.expectReads([
            "/api/session/profile",
            f.itemPath,
            f.sourcePath,
            "/api/session/profile",
            f.itemPath,
            f.sourcePath,
          ]);
        } finally {
          controller.abort();
          release();
          clearTimeout(deadline);
          await client;
          await settlement;
          for (const file of handles.keys()) {
            if (file.fd !== -1) await file.close();
          }
          await server.close();
          await rm(path, { force: true });
        }
      },
      30_000,
    );

    it("maps a catalog item 404 to not_local after profile authentication", async () => {
      const f = fixture();
      f.reply({ id: viewer });
      f.fail(404);
      expect(
        await createLocalClipOriginalChecker(f.dependencies)({
          projectId: f.input.projectId,
          clipId: f.input.clipId,
          authorization: f.dependencies.authorization,
          signal: f.input.signal,
        }),
      ).toEqual({ kind: "not_local" });
      f.expectNoOriginal(["/api/session/profile", f.itemPath]);
    });

    it.each([401, 403, 404, 503])(
      "refuses profile HTTP %i before catalog or original reads",
      async (status) => {
        const f = fixture();
        f.fail(status);
        await expect(
          createLocalClipOriginalChecker(f.dependencies)({
            projectId: f.input.projectId,
            clipId: f.input.clipId,
            authorization: f.dependencies.authorization,
            signal: f.input.signal,
          }),
        ).rejects.toMatchObject({ statusCode: status });
        f.expectNoOriginal(["/api/session/profile"]);
      },
    );

    it.each([{}, { id: "invalid" }])(
      "refuses malformed profile %j before catalog or original reads",
      async (profile) => {
        const f = fixture();
        f.reply(profile);
        await expect(
          createLocalClipOriginalChecker(f.dependencies)({
            projectId: f.input.projectId,
            clipId: f.input.clipId,
            authorization: f.dependencies.authorization,
            signal: f.input.signal,
          }),
        ).rejects.toMatchObject({ name: "ZodError" });
        f.expectNoOriginal(["/api/session/profile"]);
      },
    );

    it("refuses missing authorization before any profile, catalog or original read", async () => {
      const f = fixture();
      await expect(
        createLocalClipOriginalChecker(f.dependencies)({
          projectId: f.input.projectId,
          clipId: f.input.clipId,
          authorization: "",
          signal: f.input.signal,
        }),
      ).rejects.toMatchObject({ statusCode: 401 });
      f.expectNoOriginal([]);
    });

    it("returns not_local for a schema-valid nonclip without reading its source", async () => {
      const f = fixture();
      f.reply(
        LibraryItemSchema.parse({
          ...f.item,
          kind: "quote",
          content: { text: "A quotation" },
        }),
      );
      expect(await f.check()).toEqual({ kind: "not_local" });
      f.expectNoOriginal([f.itemPath]);
    });

    it.each([
      "youtube",
      "unregistered local video",
      "registered audio",
    ] as const)(
      "returns not_local for a clip with a %s source without looking up a locator",
      async (kind) => {
        const f = fixture();
        f.reply(f.item);
        f.reply(
          LibrarySourceSchema.parse({
            ...f.source,
            ...(kind === "youtube"
              ? {
                  kind: "youtube",
                  providerMediaId: "fixture-video",
                  details: { durationMs: 1000, channel: "Fixture" },
                }
              : kind === "registered audio"
                ? {
                    kind: "audio",
                    details: { localFile: { ...f.identity, format: "mp3" } },
                  }
                : { details: { durationMs: 1000 } }),
          }),
        );
        expect(await f.check()).toEqual({ kind: "not_local" });
        f.expectNoOriginal([f.itemPath, f.sourcePath]);
      },
    );

    it("classifies only an item 404 as not_local", async () => {
      const f = fixture();
      f.fail(404);
      expect(await f.check()).toEqual({ kind: "not_local" });
      f.expectNoOriginal([f.itemPath]);
    });

    it.each([401, 403, 503])(
      "propagates item HTTP %i without a source or locator read",
      async (status) => {
        const f = fixture();
        f.fail(status);
        await expect(f.check()).rejects.toMatchObject({ statusCode: status });
        f.expectNoOriginal([f.itemPath]);
      },
    );

    it.each([404, 401, 403, 503])(
      "propagates source HTTP %i without a locator read",
      async (status) => {
        const f = fixture();
        f.reply(f.item);
        f.fail(status);
        await expect(f.check()).rejects.toMatchObject({ statusCode: status });
        f.expectNoOriginal([f.itemPath, f.sourcePath]);
      },
    );

    it("rejects absent authorization before any cloud or locator read", async () => {
      const f = fixture();
      f.dependencies.authorization = "";
      await expect(f.check()).rejects.toMatchObject({ statusCode: 401 });
      f.expectNoOriginal([]);
    });

    it.each(["projectId", "id"] as const)(
      "rejects a mismatched item %s",
      async (field) => {
        const f = fixture();
        f.reply(LibraryItemSchema.parse({ ...f.item, [field]: randomUUID() }));
        await expect(f.check()).rejects.toMatchObject({ statusCode: 502 });
        f.expectNoOriginal([f.itemPath]);
      },
    );

    it.each(["projectId", "id"] as const)(
      "rejects a mismatched source %s",
      async (field) => {
        const f = fixture();
        f.reply(f.item);
        f.reply(
          LibrarySourceSchema.parse({ ...f.source, [field]: randomUUID() }),
        );
        await expect(f.check()).rejects.toMatchObject({ statusCode: 502 });
        f.expectNoOriginal([f.itemPath, f.sourcePath]);
      },
    );

    it.each(["projectId", "clipId", "userId"] as const)(
      "rejects malformed input %s before issuing requests",
      async (field) => {
        const f = fixture();
        f.input[field] = "../invalid";
        await expect(f.check()).rejects.toMatchObject({ name: "ZodError" });
        f.expectNoOriginal([]);
      },
    );

    it("propagates a locator store failure without invoking the resolver", async () => {
      const f = fixture();
      f.reply(f.item);
      f.reply(f.source);
      const error = new Error("locator database unavailable");
      f.get.mockImplementationOnce(() => {
        throw error;
      });
      await expect(f.check()).rejects.toBe(error);
      expect(f.get).toHaveBeenCalledExactlyOnceWith({
        userId: f.input.userId,
        projectId: f.input.projectId,
        sourceId: f.item.sourceId,
      });
      expect(f.resolve).not.toHaveBeenCalled();
      f.expectReads([f.itemPath, f.sourcePath]);
    });

    it.each(["item", "source"] as const)(
      "propagates malformed %s responses",
      async (boundary) => {
        const f = fixture();
        if (boundary === "source") f.reply(f.item);
        f.reply({ id: randomUUID() });
        await expect(f.check()).rejects.toMatchObject({ name: "ZodError" });
        f.expectNoOriginal(
          boundary === "item" ? [f.itemPath] : [f.itemPath, f.sourcePath],
        );
      },
    );

    it.each(["item", "source"] as const)(
      "propagates %s transport failure as 503",
      async (boundary) => {
        const f = fixture();
        if (boundary === "source") f.reply(f.item);
        f.fetch.mockRejectedValueOnce(new Error("network unavailable"));
        await expect(f.check()).rejects.toMatchObject({ statusCode: 503 });
        f.expectNoOriginal(
          boundary === "item" ? [f.itemPath] : [f.itemPath, f.sourcePath],
        );
      },
    );

    it("looks up only the authenticated user's exact project and source and awaits closing the verified descriptor", async () => {
      const f = fixture();
      const path = join(root, `scope-${f.input.clipId}.mp4`);
      await writeFile(path, f.bytes);
      const location = await pickedLocation(path);
      const key = {
        userId: f.input.userId,
        projectId: f.input.projectId,
        sourceId: f.item.sourceId,
      };
      // A creator's locator and locators with just one wrong key component
      // must not stand in for the current authenticated account's locator.
      for (const decoy of [
        { ...key, userId: owner },
        { ...key, projectId: randomUUID() },
        { ...key, sourceId: randomUUID() },
      ]) {
        expect(f.locations.save(decoy, location)).toBe(true);
      }
      f.resolve.mockImplementation(f.realResolve);
      f.reply(f.item);
      f.reply(f.source);
      expect(await f.check()).toEqual({ kind: "relink_required" });
      expect(f.get).toHaveBeenCalledExactlyOnceWith(key);
      expect(f.resolve).toHaveBeenCalledExactlyOnceWith(
        undefined,
        f.identity,
        f.input.signal,
      );
      f.expectReads([f.itemPath, f.sourcePath]);

      f.fetch.mockClear();
      f.get.mockClear();
      f.resolve.mockClear();
      expect(f.locations.save(key, location)).toBe(true);
      let original:
        Awaited<ReturnType<typeof originals.resolveOriginal>> | undefined;
      let close: (() => Promise<void>) | undefined;
      let closePromise: Promise<void> | undefined;
      let releaseClose!: () => void;
      let enteredClose!: () => void;
      const closing = new Promise<void>((done) => {
        enteredClose = done;
      });
      const allowClose = new Promise<void>((done) => {
        releaseClose = done;
      });
      f.resolve.mockImplementation(async (...args) => {
        original = await f.realResolve(...args);
        const file = original.file;
        const actualClose = file.close.bind(file);
        close = vi.spyOn(file, "close").mockImplementation(() => {
          enteredClose();
          closePromise = allowClose.then(() => actualClose());
          return closePromise;
        });
        return original;
      });
      f.reply(f.item);
      f.reply(f.source);
      let finished = false;
      const result = f.check().finally(() => {
        finished = true;
      });
      try {
        // Race the close entry with completion so omitting close fails promptly.
        await Promise.race([closing, result]);
        // Let a premature return settle before releasing the descriptor.
        await new Promise<void>((done) => setImmediate(done));
        expect(close).toHaveBeenCalledTimes(1);
        expect(finished).toBe(false);
        expect(original!.file.fd).toBeGreaterThanOrEqual(0);
      } finally {
        releaseClose();
        await result.catch(() => undefined);
        await closePromise;
        if (original && original.file.fd !== -1) await original.file.close();
      }
      expect(await result).toMatchObject({ kind: "available" });
      expect(original!.file.fd).toBe(-1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(f.get).toHaveBeenCalledExactlyOnceWith(key);
      expect(f.resolve).toHaveBeenCalledExactlyOnceWith(
        { ...location, revision: 1 },
        f.identity,
        f.input.signal,
      );
      f.expectReads([f.itemPath, f.sourcePath]);
    });

    it.each(["unexpected resolver error", "cancellation"] as const)(
      "propagates %s without classifying it as a relink",
      async (kind) => {
        const f = fixture();
        const location = {
          root: "/fixture",
          rootDevice: "1",
          rootInode: "2",
          filename: "clip.mp4",
          revision: 1,
        };
        f.get.mockReturnValue(location);
        f.reply(f.item);
        f.reply(f.source);
        const error =
          kind === "cancellation"
            ? new DOMException("Cancelled", "AbortError")
            : new Error("unexpected resolver failure");
        f.resolve.mockImplementationOnce(
          async (_location, _identity, signal) => {
            if (kind === "cancellation") {
              f.controller.abort(error);
              signal!.throwIfAborted();
            }
            throw error;
          },
        );
        await expect(f.check()).rejects.toBe(error);
        expect(f.get).toHaveBeenCalledExactlyOnceWith({
          userId: f.input.userId,
          projectId: f.input.projectId,
          sourceId: f.item.sourceId,
        });
        expect(f.resolve).toHaveBeenCalledExactlyOnceWith(
          location,
          f.identity,
          f.input.signal,
        );
        f.expectReads([f.itemPath, f.sourcePath]);
      },
    );
  });

  it.each([
    ["mp4", "mov"],
    ["mov", "mp4"],
  ])(
    "re-registers a moved %s as %s through its legacy receipt",
    async (from, to) => {
      const first = join(root, `Before re-adding ${from}.${from}`);
      const bytes = Buffer.concat([
        await readFile(video),
        Buffer.from(`re-registration padding ${from}`),
      ]);
      await writeFile(first, bytes);
      const source = await register(first);
      const identity = {
        sha256: digest(bytes),
        byteSize: bytes.length,
        format: from,
      };
      // A receipt written before extension-independent matching was introduced.
      await database.query(
        "UPDATE library_sources SET create_fingerprint=$1 WHERE id=$2",
        [
          digest(
            Buffer.from(JSON.stringify({ kind: "local_video", identity })),
          ),
          source.id,
        ],
      );
      const availability = async () =>
        (
          await agent.inject({
            url: `${project}/local-files/${source.id}/availability`,
            headers: desktopHeaders(),
          })
        ).json();
      expect(await availability()).toEqual({ status: "available" });
      const moved = join(scratch, `Renamed after moving ${from}.${to}`);
      await rename(first, moved);
      expect(await availability()).toEqual({ status: "relink_required" });
      for (const different of [
        Buffer.concat([bytes.subarray(0, -1), Buffer.from("!")]),
        Buffer.concat([bytes, Buffer.from("!")]),
      ]) {
        await writeFile(first, different);
        expect((await choose(first, source.id)).statusCode).toBe(409);
      }
      expect(await availability()).toEqual({ status: "relink_required" });
      expect(
        (
          await cloudWrite("/local-files", {
            kind: "image",
            title: "Wrong kind",
            identity: { ...identity, format: "png" },
            width: 480,
            height: 240,
            thumbnail: (await sharp(image).resize(240).toBuffer()).toString(
              "base64",
            ),
          })
        ).statusCode,
      ).toBe(409);
      expect(await register(moved)).toEqual(source);
      expect(await availability()).toEqual({ status: "available" });
    },
    30_000,
  );

  it("reports relink-required after the original is rewritten in place between range requests", async () => {
    const path = join(root, "Rewritten in place.mp4");
    const bytes = Buffer.concat([
      await readFile(video),
      Buffer.from("rewrite padding"),
    ]);
    await writeFile(path, bytes);
    const source = await register(path);
    const file = `${project}/local-files/${source.id}`;
    const ranged = (range: string) =>
      agent.inject({
        url: file + "/original",
        headers: { ...desktopHeaders(), range },
      });
    const first = await ranged("bytes=100-199");
    expect(first.statusCode).toBe(206);
    expect(first.rawPayload.equals(bytes.subarray(100, 200))).toBe(true);
    const writer = await open(path, "r+");
    await writer.write(Buffer.from("REWRITTEN"), 0, 9, 150);
    await writer.close();
    expect((await ranged("bytes=100-199")).statusCode).toBe(409);
    const availability = await agent.inject({
      url: file + "/availability",
      headers: desktopHeaders(),
    });
    expect(availability.json()).toEqual({ status: "relink_required" });
  }, 30_000);

  describe("verified full-length playable video", () => {
    let path: string;
    let source: LibrarySource;
    const file = () => `${project}/local-files/${source.id}`;
    const get = (
      suffix: string,
      headers: Record<string, string> = desktopHeaders(),
    ) => agent.inject({ url: file() + suffix, headers });
    function deferred() {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      // The caller can await a different event first.
      void promise.catch(() => {});
      return { promise, resolve, reject };
    }

    beforeAll(async () => {
      path = join(root, "Full-length ProRes.mov");
      await generateLongProRes(path, tools.ffmpeg);
      const probe = await probeVideoFixture(path, tools.ffprobe);
      expect(probe.streams).toEqual([
        { codec_type: "video", codec_name: "prores", width: 640, height: 360 },
        { codec_type: "audio", codec_name: "pcm_s16le" },
      ]);
      expect(Number(probe.format.duration)).toBe(40);
      source = await register(path);
      expect(source).toMatchObject({
        kind: "local_video",
        details: { durationMs: 40_000 },
      });
    }, 120_000);

    afterEach(() => {
      sourceOverride = undefined;
      vi.restoreAllMocks();
    });

    it.each([
      ["", 40],
      ["?start=31", 9],
    ] as const)(
      "streams H.264/AAC for about %s query / %i seconds without cloud writes",
      async (query, duration) => {
        const before = cloudCalls.length;
        const result = await get("/playable" + query, {
          ...desktopHeaders(),
          ...(query && { range: "bytes=0-9" }),
        });
        expect(result.statusCode).toBe(200);
        expect(result.headers).toMatchObject({
          "content-type": "video/mp4",
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        });
        for (const header of [
          "content-length",
          "content-range",
          "accept-ranges",
        ])
          expect(result.headers[header]).toBeUndefined();
        expect(result.rawPayload.includes(Buffer.from("moof"))).toBe(true);
        expect(cloudCalls.slice(before)).toEqual(
          expect.arrayContaining([
            { method: "GET", path: project + "/sources/" + source.id },
            { method: "GET", path: "/api/session/profile" },
          ]),
        );
        expect(cloudCalls.slice(before)).toHaveLength(2);
        // This file is only a test probe of the HTTP body, not an app derivative.
        const output = join(scratch, `playback-${duration}.mp4`);
        await writeFile(output, result.rawPayload);
        const { stdout } = await execFileAsync(tools.ffprobe, [
          "-v",
          "error",
          "-show_entries",
          "format=duration:stream=codec_type,codec_name",
          "-of",
          "json",
          output,
        ]);
        const probe = JSON.parse(stdout);
        expect(probe.streams).toEqual([
          { codec_name: "h264", codec_type: "video" },
          { codec_name: "aac", codec_type: "audio" },
        ]);
        expect(
          Math.abs(Number(probe.format.duration) - duration),
        ).toBeLessThanOrEqual(1);
      },
      120_000,
    );

    // This opt-in integration test decodes the actual verified late-range
    // route response in Chrome on Mac. It does not exercise Electron's custom
    // protocol or the application's saved-range controls; native acceptance
    // must still cover those separately.
    it.skipIf(
      process.platform !== "darwin" ||
        process.env.VERA_REAL_LOCAL_VIDEO_DECODER !== "1",
    )(
      "decodes real pictures from a verified 31-second converted stream",
      async () => {
        const result = await get("/playable?start=31");
        expect(result.statusCode).toBe(200);
        expect(result.headers["content-type"]).toBe("video/mp4");
        const output = join(scratch, "decoder-late.mp4");
        await writeFile(output, result.rawPayload);
        const probe = await probeVideoFixture(output, tools.ffprobe);
        expect(probe.streams).toEqual([
          expect.objectContaining({ codec_type: "video", codec_name: "h264" }),
          expect.objectContaining({ codec_type: "audio", codec_name: "aac" }),
        ]);
        expect(Math.abs(Number(probe.format.duration) - 9)).toBeLessThanOrEqual(
          1,
        );
        const { chromium } = await import("@playwright/test");
        const browser = await chromium.launch({ channel: "chrome" });
        try {
          const page = await browser.newPage();
          // Only this synthetic test document and the actual agent response.
          // Buffering here is intentional: native streaming is a separate gate.
          const origin = "http://local-video-fixture.invalid";
          await page.route(origin + "/", (route) =>
            route.fulfill({
              contentType: "text/html",
              body: '<video src="/late.mp4" muted controls></video>',
            }),
          );
          await page.route(origin + "/late.mp4", (route) =>
            route.fulfill({
              contentType: "video/mp4",
              body: result.rawPayload,
            }),
          );
          await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
          const video = page.locator("video");
          const evidence = await video.evaluate(async (element) => {
            const media = element as HTMLVideoElement;
            let timer: number | undefined;
            try {
              return await Promise.race([
                (async () => {
                  const frame = () =>
                    new Promise<VideoFrameCallbackMetadata>((resolve) => {
                      media.requestVideoFrameCallback((_now, metadata) =>
                        resolve(metadata),
                      );
                    });
                  await media.play();
                  const first = await frame();
                  const later = await frame();
                  return {
                    width: media.videoWidth,
                    height: media.videoHeight,
                    firstTime: first.mediaTime,
                    laterTime: later.mediaTime,
                    firstFrames: first.presentedFrames,
                    laterFrames: later.presentedFrames,
                    duration: media.duration,
                  };
                })(),
                new Promise<never>((_resolve, reject) => {
                  timer = window.setTimeout(
                    () =>
                      reject(new Error("No advancing decoded frames in 10s")),
                    10_000,
                  );
                }),
              ]);
            } finally {
              window.clearTimeout(timer);
            }
          });
          expect(evidence.width).toBeGreaterThan(0);
          expect(evidence.height).toBeGreaterThan(0);
          expect(evidence.laterFrames).toBeGreaterThan(evidence.firstFrames);
          expect(evidence.laterTime).toBeGreaterThan(evidence.firstTime);
          expect(evidence.firstTime).toBeLessThan(3);
          console.log(
            "Verified 31-second offset, decoded frame evidence",
            evidence,
          );
        } finally {
          await browser.close();
        }
      },
      120_000,
    );

    it("refuses invalid offsets, duplicate or unknown keys and unverified durations", async () => {
      const resolve = vi.spyOn(originals, "resolveOriginal");
      for (const query of [
        "?start=-1",
        "?start=abc",
        "?start=40.001",
        "?start=Infinity",
        "?start=",
        "?start=%20",
        "?start=0x10",
        "?start=1&start=2",
        "?path=elsewhere",
      ]) {
        const result = await get("/playable" + query);
        expect(result.statusCode, query).toBe(400);
      }
      const details = { ...source.details };
      if ("durationMs" in details) delete details.durationMs;
      sourceOverride = { ...source, details };
      expect((await get("/playable")).statusCode).toBe(422);
      expect(resolve).not.toHaveBeenCalled();
    });

    it("admits the exact duration boundary and closes the descriptor if spawning throws", async () => {
      const resolve = vi.spyOn(originals, "resolveOriginal");
      const playback = vi
        .spyOn(referenceVideo, "streamReferencePlayback")
        .mockImplementation(() => {
          throw new Error("Synthetic spawn failure");
        });
      expect((await get("/playable?start=40")).statusCode).toBe(500);
      expect(playback).toHaveBeenCalledExactlyOnceWith(
        expect.any(Number),
        tools,
        { startSeconds: 40, signal: expect.any(AbortSignal) },
      );
      expect(resolve).toHaveBeenCalledTimes(1);
      const original = await resolve.mock.results[0]!.value;
      expect(original.file.fd).toBe(-1);
    });

    it("checks every emitted playback chunk and the completed descriptor", async () => {
      const realResolve = originals.resolveOriginal;
      const resolve = vi
        .spyOn(originals, "resolveOriginal")
        .mockImplementation(async (...args) => {
          const original = await realResolve(...args);
          vi.spyOn(original, "checkContent");
          return original;
        });
      vi.spyOn(referenceVideo, "streamReferencePlayback").mockReturnValue({
        // Object mode makes the two synthetic chunks deterministic; the
        // route itself still emits a byte-mode HTTP response.
        stream: Readable.from([Buffer.from("one"), Buffer.from("two")]),
        done: Promise.resolve(),
      });
      const response = await get("/playable");
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload.toString()).toBe("onetwo");
      const original = await resolve.mock.results[0]!.value;
      expect(original.checkContent).toHaveBeenCalledTimes(3);
      expect(original.file.fd).toBe(-1);
    });

    it("does not complete the HTTP response when FFmpeg fails after stdout ends", async () => {
      const result = deferred();
      const resolve = vi.spyOn(originals, "resolveOriginal");
      const payload = Buffer.from("synthetic partial media");
      vi.spyOn(referenceVideo, "streamReferencePlayback").mockReturnValue({
        stream: Readable.from([payload], { objectMode: false }),
        done: result.promise,
      });
      const server = launch();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const address = await server.listen({ host: "127.0.0.1", port: 0 });
        const response = await fetch(address + file() + "/playable", {
          headers: desktopHeaders(),
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        expect(Buffer.from(first.value!)).toEqual(payload);
        const original = await resolve.mock.results[0]!.value;
        expect(original.file.fd).toBeGreaterThanOrEqual(0);
        result.reject(new Error("Synthetic child exit failure"));
        await expect(reader.read()).rejects.toThrow();
        expect(controller.signal.aborted).toBe(false);
        expect(original.file.fd).toBe(-1);
      } finally {
        clearTimeout(timeout);
        result.reject(new Error("Test finished"));
        controller.abort();
        await server.close();
      }
    });

    it("preserves original-route refusals for missing native action and other users", async () => {
      const { "x-research-video-native-action": _native, ...noNative } =
        desktopHeaders();
      for (const headers of [
        noNative,
        { ...desktopHeaders(), "x-research-video-native-action": "wrong" },
        desktopHeaders(viewer),
        desktopHeaders(outsider),
      ]) {
        const original = await get("/original", headers);
        const playable = await get("/playable", headers);
        expect(playable.statusCode).toBe(original.statusCode);
        expect(playable.json().error).toEqual(original.json().error);
        expect(playable.statusCode).toBeGreaterThanOrEqual(400);
      }
      expect((await get("/playable", noNative)).statusCode).toBe(401);
      expect((await get("/playable", desktopHeaders(viewer))).statusCode).toBe(
        409,
      );
      for (const nonVideo of [image, audio]) {
        const registered = await register(nonVideo);
        const result = await agent.inject({
          url: `${project}/local-files/${registered.id}/playable`,
          headers: desktopHeaders(),
        });
        expect(result.statusCode).toBe(404);
      }
    }, 45_000);

    it("refuses a moved or replaced original with the same relink error", async () => {
      const originalPath = join(root, "Relink playback.mov");
      await copyFile(path, originalPath);
      // Distinct identity so the registration does not move the main fixture.
      const padding = await open(originalPath, "a");
      try {
        await padding.writeFile("relink playback fixture");
      } finally {
        await padding.close();
      }
      const registered = await register(originalPath);
      const url = `${project}/local-files/${registered.id}`;
      const read = (suffix: string) =>
        agent.inject({ url: url + suffix, headers: desktopHeaders() });
      const moved = join(scratch, "Moved playable.mov");
      await rename(originalPath, moved);
      async function expectRelink() {
        const original = await read("/original");
        const playable = await read("/playable");
        expect(original.statusCode).toBe(409);
        expect(playable.statusCode).toBe(409);
        expect(playable.json().error).toEqual(original.json().error);
        expect((await read("/availability")).json()).toEqual({
          status: "relink_required",
        });
      }
      await expectRelink();
      await copyFile(moved, originalPath);
      const replacement = await open(originalPath, "r+");
      try {
        // Keep the media decodable and size unchanged: refusal must come
        // from the verified hash, not FFmpeg failing to parse the file.
        await replacement.write(
          Buffer.from("different"),
          0,
          9,
          (await replacement.stat()).size - 9,
        );
      } finally {
        await replacement.close();
      }
      await expectRelink();
    }, 120_000);

    it.each(["rewrite", "disconnect"] as const)(
      "aborts a real HTTP stream on %s and closes the fd only after FFmpeg exits",
      async (action) => {
        // Use real FFmpeg and the real guard. Pause at the second output
        // check so the client can deterministically act after the first chunk.
        const originalPath = join(root, `Playback ${action}.mov`);
        await copyFile(path, originalPath);
        const padding = await open(originalPath, "a");
        try {
          await padding.writeFile(`playback ${action} fixture`);
        } finally {
          await padding.close();
        }
        const registered = await register(originalPath);
        const url = `${project}/local-files/${registered.id}`;
        const server = launch();
        const controller = new AbortController();
        const reached = deferred();
        const proceed = deferred();
        const closed = deferred();
        const aborted = deferred();
        let childSettled = false;
        let childFailed = false;
        let closedAfterChild = false;
        let deadlineExpired = false;
        let descriptor = -2;
        let checks = 0;
        const realPlayback = referenceVideo.streamReferencePlayback;
        const playback = vi
          .spyOn(referenceVideo, "streamReferencePlayback")
          .mockImplementation((...args) => {
            const running = realPlayback(...args);
            const signal = args[2].signal;
            if (signal?.aborted) aborted.resolve();
            else
              signal?.addEventListener("abort", () => aborted.resolve(), {
                once: true,
              });
            void running.done.then(
              () => {
                childSettled = true;
              },
              () => {
                childSettled = true;
                childFailed = true;
              },
            );
            return running;
          });
        const realResolve = originals.resolveOriginal;
        const resolve = vi
          .spyOn(originals, "resolveOriginal")
          .mockImplementation(async (...args) => {
            const original = await realResolve(...args);
            const check = original.checkContent;
            vi.spyOn(original, "checkContent").mockImplementation(async () => {
              if (++checks === 2) {
                reached.resolve();
                await proceed.promise;
              }
              await check();
            });
            const close = original.file.close.bind(original.file);
            vi.spyOn(original.file, "close").mockImplementation(async () => {
              closedAfterChild = childSettled;
              await close();
              descriptor = original.file.fd;
              closed.resolve();
            });
            return original;
          });
        const timeout = setTimeout(() => {
          deadlineExpired = true;
          controller.abort();
          proceed.resolve();
          reached.reject(new Error("Second verified chunk did not arrive"));
          closed.reject(new Error("Playback descriptor did not close"));
          aborted.reject(new Error("Server did not observe disconnect"));
        }, 30_000);
        try {
          const address = await server.listen({ host: "127.0.0.1", port: 0 });
          const response = await fetch(address + url + "/playable", {
            headers: desktopHeaders(),
            signal: controller.signal,
          });
          expect(response.status).toBe(200);
          const reader = response.body!.getReader();
          const first = await reader.read();
          expect(first.done).toBe(false);
          expect(first.value!.byteLength).toBeGreaterThan(0);
          await reached.promise;
          if (action === "rewrite") {
            const writer = await open(originalPath, "r+");
            try {
              // Modify padding, not the media bitstream: only the integrity
              // guard should refuse this otherwise-decodable original.
              await writer.write(
                Buffer.from("changed"),
                0,
                7,
                (await writer.stat()).size - 7,
              );
            } finally {
              await writer.close();
            }
          } else {
            expect(childSettled).toBe(false);
            controller.abort();
            await aborted.promise;
          }
          proceed.resolve();
          await expect(
            (async () => {
              while (!(await reader.read()).done) {
                /* drain until abort */
              }
            })(),
          ).rejects.toThrow();
          await closed.promise;
          expect(deadlineExpired).toBe(false);
          expect(playback).toHaveBeenCalledTimes(1);
          expect(resolve).toHaveBeenCalledTimes(1);
          expect(childSettled).toBe(true);
          // A transcode may finish just before a rewrite is detected, but a
          // disconnect while it is backpressured must cancel it.
          if (action === "disconnect") expect(childFailed).toBe(true);
          expect(closedAfterChild).toBe(true);
          expect(descriptor).toBe(-1);
          const opened = await resolve.mock.results[0]!.value;
          expect(opened.file.close).toHaveBeenCalledTimes(1);
        } finally {
          clearTimeout(timeout);
          controller.abort();
          proceed.resolve();
          await server.close();
        }
        resolve.mockRestore();
        playback.mockRestore();
        if (action === "rewrite") {
          const availability = await agent.inject({
            url: url + "/availability",
            headers: desktopHeaders(),
          });
          expect(availability.json()).toEqual({ status: "relink_required" });
        }
      },
      120_000,
    );
  });

  it("reports the 30-minute limit instead of a generic speech-track error", async () => {
    const long = join(root, "Forty minutes.mp4");
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=64x64:rate=1",
      "-t",
      String(31 * 60),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      long,
    ]);
    const source = await register(long);
    const response = await agent.inject({
      method: "POST",
      url: `${project}/local-files/${source.id}/transcript`,
      headers: desktopHeaders(),
    });
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({
      error: { message: expect.stringContaining("up to 30 minutes") },
    });
  }, 90_000);

  it("reports the speech extraction size limit without starting transcription", async () => {
    const path = join(root, "Oversize speech output.mp4");
    await writeFile(
      path,
      Buffer.concat([
        await readFile(video),
        Buffer.from("oversized-speech-route fixture"),
      ]),
    );
    const source = await register(path);
    expect(source.kind).toBe("local_video");
    const file = `/local-files/${source.id}`;
    const before = await request(file + "/transcript");
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).toEqual({ transcript: null });
    const callsBefore = transcribe.mock.calls.length;
    const writesBefore = writes.length;

    // Stub only FFmpeg's output, not the extractor or its error mapping.
    // A sparse file crosses the speech cap without allocating a large buffer.
    const run = vi
      .spyOn(SpawnMediaCommandRunner.prototype, "run")
      .mockImplementation(async (_executable, args) => {
        const output = args.at(-1)!;
        expect(output.endsWith("/speech.wav")).toBe(true);
        const out = await open(output, "wx");
        try {
          await out.truncate(MaxSpeechWavBytes + 1);
        } finally {
          await out.close();
        }
        return { stdout: "", stderr: "" };
      });
    try {
      const response = await agent.inject({
        method: "POST",
        url: project + file + "/transcript",
        headers: desktopHeaders(),
      });
      expect(run).toHaveBeenCalledTimes(1);
      const [executable, args, options] = run.mock.calls[0]!;
      expect(executable).toBe(tools.ffmpeg);
      expect(args).toEqual(
        expect.arrayContaining(["-i", "fd:", "-c:a", "pcm_s16le"]),
      );
      expect(options?.inputFd).toEqual(expect.any(Number));
      expect(response.statusCode, response.body).toBe(422);
      expect(response.json()).toMatchObject({
        error: {
          message:
            "The extracted speech audio is too large to transcribe. Use a recording of 30 minutes or less.",
        },
      });
      expect(transcribe.mock.calls.length).toBe(callsBefore);
      expect(writes.slice(writesBefore)).toEqual([]);
      const after = await request(file + "/transcript");
      expect(after.statusCode, after.body).toBe(200);
      expect(after.json()).toEqual({ transcript: null });
    } finally {
      run.mockRestore();
    }
  }, 30_000);

  it("refuses symlinks, hardlinks, root substitution and stale locator updates", async () => {
    const aliases = join(scratch, "aliases");
    await mkdir(aliases);
    const shortcut = join(aliases, "linked.png");
    await symlink(image, shortcut);
    expect((await choose(shortcut)).statusCode).toBe(409);
    await rm(shortcut);
    await link(image, shortcut);
    expect((await choose(shortcut)).statusCode).toBe(409);
    await rm(shortcut);
    const locator = await pickedLocation(shortcut);
    await rename(aliases, join(scratch, "old-identity"));
    await mkdir(aliases);
    await copyFile(image, shortcut);
    await expect(openOriginal(locator)).rejects.toThrow("Relink");
    const locations = new LocalFileLocations(local);
    const key = {
      userId: owner,
      sourceId: randomUUID(),
      projectId: randomUUID(),
    };
    expect(locations.save(key, locator)).toBe(true);
    expect(locations.save(key, await pickedLocation(image), 1)).toBe(true);
    expect(locations.save(key, locator, 1)).toBe(false);
    expect(locations.get(key)?.revision).toBe(2);
    expect(locations.get({ ...key, userId: viewer })).toBeUndefined();
  });
  it("refuses a real video disguised as an audio original before publishing", async () => {
    const disguised = join(root, "Not audio.m4a");
    await copyFile(video, disguised);
    const before = writes.length;
    expect((await choose(disguised)).statusCode).toBe(422);
    expect(writes).toHaveLength(before);
  });

  it("registers a WAV over the upload limit and shares only bounded audio derivatives", async () => {
    const large = join(root, "Five minute audio.wav");
    await execFileAsync(tools.ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=300",
      "-ac",
      "2",
      "-c:a",
      "pcm_s16le",
      large,
    ]);
    const { size } = await stat(large);
    expect(size).toBeGreaterThan(MaxAudioBytes);
    const before = writes.length;
    const source = await register(large);
    expect(source.kind).toBe("audio");
    expect(source.details).toMatchObject({
      localFile: { byteSize: size, format: "wav" },
    });
    const manifest = await request(`/audio/${source.id}`, viewer);
    expect(manifest.statusCode, manifest.body).toBe(200);
    expect(manifest.json()).toMatchObject({
      durationMs: 300_000,
      playbackDurationMs: AudioPreviewLimitMs,
    });
    expect(manifest.json().peaks).toHaveLength(AudioPeakCount);
    expect(
      manifest.json().peaks.every((peak: number) => peak > 0 && peak <= 1),
    ).toBe(true);
    const waveform = await request(`/audio/${source.id}/waveform`, viewer);
    expect(waveform.statusCode, waveform.body).toBe(200);
    const detail = decodeAudioWaveformDetail(waveform.json().detail);
    expect(detail).toHaveLength(AudioWaveformDetailCount);
    expect(detail.every((peak) => peak > 0 && peak <= 1)).toBe(true);
    const playback = await request(`/audio/${source.id}/playback`, viewer);
    expect(playback.statusCode).toBe(200);
    expect(playback.rawPayload.length).toBe(44 + AudioPreviewLimitMs * 16);
    expect(playback.rawPayload.toString("ascii", 0, 4)).toBe("RIFF");
    expect(writes.slice(before)).toHaveLength(1);
    expect(writes[before]?.path).toBe(project + "/audio/from-file");
    expect(Buffer.byteLength(writes[before]?.body ?? "")).toBeLessThan(
      350 * 1024,
    );
    expect(JSON.parse(writes[before]!.body!)).not.toHaveProperty("path");
    const originalSha256 = await fileDigest(large);
    expect(manifest.json()).toMatchObject({ origin: { originalSha256 } });
    expect(digest(playback.rawPayload)).not.toBe(originalSha256);
    expect(JSON.parse(writes[before]!.body!)).toMatchObject({ originalSha256 });
    const transcriptPath = `/audio/${source.id}/transcript`;
    const invokeSpeech = () =>
      agent.inject({
        method: "POST",
        url: `${project}/local-files/${source.id}/transcript`,
        headers: desktopHeaders(),
      });
    const beforeSpeech = writes.length;
    const bufferCalls = transcribe.mock.calls.length;
    referenceSpeech.mockClear();
    // A change inside the descriptor callback must be refused before Whisper
    // can accept the result; the same file can be relinked after restoration.
    const backup = join(scratch, "large-original-backup.wav");
    await copyFile(large, backup);
    const rewrite = async () => {
      const writer = await open(large, "r+");
      try {
        await writer.write(Buffer.from([0xaa, 0xbb]), 0, 2, size - 2);
      } finally {
        await writer.close();
      }
    };
    const fakeTranscript = {
      audioSha256: originalSha256,
      language: "en",
      model: "fixture",
      segments: [{ startMs: 18_000, endMs: 19_000, text: "Synthetic cue" }],
    };
    referenceSpeech.mockImplementationOnce(async (_id, withFile) => {
      await withFile(async (file) => {
        expect((await file.stat()).size).toBe(size);
        await rewrite();
      });
      throw new Error("Descriptor verification did not reject the rewrite");
    });
    expect((await invokeSpeech()).statusCode).toBe(409);
    expect(JSON.parse(writes.at(-1)!.body!)).toMatchObject({
      outcome: "deferred",
    });
    expect((await request(transcriptPath, viewer)).json()).toEqual({
      transcript: null,
    });
    expect((await choose(large, source.id)).statusCode).toBe(409);
    const restore = async () => {
      await rm(large);
      await copyFile(backup, large);
      expect((await choose(large, source.id)).statusCode).toBe(200);
    };
    await restore();
    // A mutation after the descriptor closes (e.g. during Whisper) is also
    // refused by the final verification, not just by the decoder.
    referenceSpeech.mockImplementationOnce(async (_id, withFile) => {
      await withFile(async (file) => {
        expect((await file.stat()).size).toBe(size);
      });
      await rewrite();
      return fakeTranscript;
    });
    expect((await invokeSpeech()).statusCode).toBe(409);
    expect(JSON.parse(writes.at(-1)!.body!)).toMatchObject({
      outcome: "deferred",
    });
    await restore();
    referenceSpeech.mockImplementationOnce(async () => ({
      ...fakeTranscript,
      audioSha256: digest(playback.rawPayload),
    }));
    expect((await invokeSpeech()).statusCode).toBe(409);
    expect(JSON.parse(writes.at(-1)!.body!)).toMatchObject({
      outcome: "deferred",
    });
    const saved = await invokeSpeech();
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toEqual(fakeTranscript);
    expect(referenceSpeech.mock.lastCall).toEqual([
      source.id,
      expect.any(Function),
      originalSha256,
      300_000,
      expect.any(AbortSignal),
    ]);
    expect(transcribe).toHaveBeenCalledTimes(bufferCalls);
    const jobWrites = writes.slice(beforeSpeech);
    expect(jobWrites.map((write) => write.path)).toEqual(
      Array.from({ length: 4 }, () => [
        project + transcriptPath + "/claim",
        project + transcriptPath + "/complete",
      ]).flat(),
    );
    expect(JSON.parse(jobWrites.at(-1)!.body!)).toMatchObject({
      origin: "file",
      audioSha256: originalSha256,
      durationMs: 300_000,
      outcome: "ready",
      transcript: fakeTranscript,
    });
    expect(Buffer.byteLength(jobWrites.at(-1)!.body!)).toBeLessThan(4096);
    expect((await request(transcriptPath, viewer)).json()).toEqual({
      transcript: fakeTranscript,
    });
    await rm(large);
    await agent.close();
    agent = launch(false);
    expect((await invokeSpeech()).json()).toEqual(fakeTranscript);
    expect(referenceSpeech).toHaveBeenCalledTimes(4);
    expect(writes).toHaveLength(beforeSpeech + 8);
    expect(
      (await request(`/audio/${source.id}/playback`, viewer)).rawPayload,
    ).toEqual(playback.rawPayload);
  }, 90_000);
});
