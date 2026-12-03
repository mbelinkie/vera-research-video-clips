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
import { createLocalAgent } from "./app.ts";
import { openOriginal, pickedLocation } from "./local-file-original.ts";
import * as originals from "./local-file-original.ts";
import { checkLocalClipOriginal } from "./local-files.ts";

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
    const { pathname } = new URL(req.url);
    const body = await req.text();
    if (req.method === "POST") writes.push({ path: pathname, body });
    const response = await cloud.inject({
      method: req.method as "HEAD" | "GET" | "POST",
      url: pathname,
      headers: Object.fromEntries(req.headers),
      ...(body && { payload: body }),
    });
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
    expect(
      (await cloudWrite("/members", { userId: viewer, role: "viewer" }))
        .statusCode,
    ).toBe(204);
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
    const check = (userId = owner) =>
      checkLocalClipOriginal(
        {
          projectId: clip.projectId,
          clipId: clip.id,
          userId,
          signal: new AbortController().signal,
        },
        {
          cloudOrigin: "https://fixture.invalid",
          locations: new LocalFileLocations(local),
          authorization: auth(userId).authorization,
          fetch: fetchCloud,
        },
      );

    expect(await check()).toEqual({ kind: "available" });
    expect(await check(viewer)).toEqual({ kind: "relink_required" });
    await expect(check(outsider)).rejects.toMatchObject({ statusCode: 403 });
    const moved = join(scratch, "Moved clip original.mp4");
    await rename(path, moved);
    expect(await check()).toEqual({ kind: "relink_required" });
    const replacement = Buffer.from(bytes);
    replacement[replacement.length - 1] = bytes[bytes.length - 1]! ^ 1;
    await writeFile(path, replacement);
    expect(await check()).toEqual({ kind: "relink_required" });
    const relinked = await choose(moved, source.id);
    expect(relinked.statusCode, relinked.body).toBe(200);
    expect(await check()).toEqual({ kind: "available" });
    await rm(moved);
    expect(await check()).toEqual({ kind: "relink_required" });
  }, 45_000);

  describe("clip original classification and ownership", () => {
    afterEach(() => vi.restoreAllMocks());

    function fixture() {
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
      const bytes = Buffer.from("verified clip original fixture");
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
      expect(await result).toEqual({ kind: "available" });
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

  it("re-registering a moved file through the picker replaces the stale locator", async () => {
    const first = join(root, "Moved before re-adding.mp4");
    await writeFile(
      first,
      Buffer.concat([
        await readFile(video),
        Buffer.from("re-registration padding"),
      ]),
    );
    const source = await register(first);
    const availability = async () =>
      (
        await agent.inject({
          url: `${project}/local-files/${source.id}/availability`,
          headers: desktopHeaders(),
        })
      ).json();
    expect(await availability()).toEqual({ status: "available" });
    const moved = join(scratch, "Moved before re-adding.mp4");
    await rename(first, moved);
    expect(await availability()).toEqual({ status: "relink_required" });
    expect(await register(moved)).toEqual(source);
    expect(await availability()).toEqual({ status: "available" });
  }, 30_000);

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
    expect((await invokeSpeech()).statusCode).toBe(409);
    const role = await cloud.inject({
      method: "PATCH",
      url: project + "/sources/" + source.id,
      headers: auth(owner),
      payload: {
        expectedVersion: source.version,
        details: { ...source.details, role: "speech" },
      },
    });
    expect(role.statusCode, role.body).toBe(200);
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
    expect(writes).toHaveLength(beforeSpeech);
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
    expect(writes).toHaveLength(beforeSpeech);
    await restore();
    referenceSpeech.mockImplementationOnce(async () => ({
      ...fakeTranscript,
      audioSha256: digest(playback.rawPayload),
    }));
    expect((await invokeSpeech()).statusCode).toBe(409);
    expect(writes).toHaveLength(beforeSpeech);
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
    expect(writes.slice(beforeSpeech)).toEqual([
      { path: project + transcriptPath, body: expect.any(String) },
    ]);
    expect(JSON.parse(writes[beforeSpeech]!.body!)).toEqual({
      mode: "file",
      transcript: fakeTranscript,
    });
    expect(Buffer.byteLength(writes[beforeSpeech]!.body!)).toBeLessThan(4096);
    expect((await request(transcriptPath, viewer)).json()).toEqual({
      transcript: fakeTranscript,
    });
    await rm(large);
    await agent.close();
    agent = launch(false);
    expect((await invokeSpeech()).json()).toEqual(fakeTranscript);
    expect(referenceSpeech).toHaveBeenCalledTimes(4);
    expect(writes).toHaveLength(beforeSpeech + 1);
    expect(
      (await request(`/audio/${source.id}/playback`, viewer)).rawPayload,
    ).toEqual(playback.rawPayload);
  }, 90_000);
});
