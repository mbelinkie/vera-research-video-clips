import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  AudioPeakCount,
  AudioWaveformDetailCount,
  encodeAudioWaveformDetail,
  MaxAudioBytes,
  type AudioSpeechTranscript,
  AudioTranscriptClaimSchema,
  type AudioTranscriptLease,
} from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import {
  LibraryAudioNoSpeech,
  LibraryAudioSpeechError,
} from "@research-video/providers/library-audio-speech";
import { InvalidAudio } from "@research-video/providers/library-audio-media";
import { CaptureDenied } from "@research-video/providers/public-egress";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { authenticateDevBearer, createCloudApi } from "./app.ts";

const durationMs = 25_000;
const peaks = Array.from(
  { length: AudioPeakCount },
  (_, i) => i / AudioPeakCount,
);
const waveformDetail = encodeAudioWaveformDetail(
  Array.from({ length: AudioWaveformDetailCount }, (_, i) => (i % 256) / 255),
);
const originalSha256 = "f".repeat(64);
const sourceUrl = "https://audio.example.org/room-tone.wav";

function fixtureWav(milliseconds: number) {
  const size = milliseconds * 16;
  const bytes = Buffer.alloc(44 + size);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(size, 40);
  bytes.writeInt16LE(100, 44);
  return bytes;
}

const preview = fixtureWav(15_000);
const fullAudio = fixtureWav(durationMs);
const reader = vi.fn(async (_url: string) => fullAudio);
const prepare = vi.fn(async (_bytes: Buffer) => ({
  mimeType: "audio/wav" as const,
  durationMs,
  peaks,
  waveformDetail,
}));

const publicTranscriber = vi.fn(async (_sourceId: string, bytes: Buffer) => ({
  audioSha256: createHash("sha256").update(bytes).digest("hex"),
  language: "en",
  model: "fixture",
  segments: [{ startMs: 1000, endMs: 2000, text: "Public speech fixture" }],
}));

class CorruptibleStore extends MemoryTranscriptObjectStore {
  corrupt = false;

  override async get(key: string, versionId?: string) {
    const stored = await super.get(key, versionId);
    if (!stored || !this.corrupt) return stored;
    const bytes = stored.bytes.slice();
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    return { ...stored, bytes };
  }
}
const store = new CorruptibleStore();
let db: PGlite;
let cloud: ReturnType<typeof createCloudApi>;
const owner = randomUUID();
const viewer = randomUUID();
const outsider = randomUUID();
let projectPath: string;
let audioPath: string;

function auth(userId: string) {
  return { authorization: `Bearer ${userId}|fixture:${userId}` };
}

beforeAll(async () => {
  db = new PGlite();
  await runCloudMigrations(db);
  cloud = createCloudApi({
    catalog: new SharedProjectCatalog(db, store),
    authenticate: authenticateDevBearer,
    publicAudioReader: reader,
    publicAudioPreparation: prepare,
    transcribePublicAudio: publicTranscriber,
  });
  for (const [id, displayName] of [
    [owner, "Audio owner"],
    [viewer, "Audio viewer"],
    [outsider, "Other user"],
  ] as const) {
    const registered = await cloud.inject({
      method: "POST",
      url: "/api/session/register",
      headers: auth(id),
      payload: { displayName },
    });
    expect(registered.statusCode, registered.body).toBe(200);
  }
  const project = await cloud.inject({
    method: "POST",
    url: "/api/projects",
    headers: auth(owner),
    payload: { name: "Audio fixture" },
  });
  expect(project.statusCode, project.body).toBe(201);
  projectPath = `/api/projects/${project.json<{ id: string }>().id}`;
  audioPath = projectPath + "/audio";
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    projectPath,
    "viewer",
  );
}, 30_000);

afterAll(async () => {
  await cloud?.close();
  await db?.close();
});

function importFile(key: string, changes = {}) {
  return cloud.inject({
    method: "POST",
    url: audioPath + "/from-file",
    headers: auth(owner),
    payload: {
      idempotencyKey: key,
      title: "Generated room tone",
      role: "ambience",
      originalSha256,
      durationMs,
      peaks,
      previewBase64: preview.toString("base64"),
      ...changes,
    },
  });
}

function importUrl(key: string, url = sourceUrl, user = owner) {
  return cloud.inject({
    method: "POST",
    url: audioPath + "/from-url",
    headers: auth(user),
    payload: { idempotencyKey: key, title: "Rejected public audio", url },
  });
}

async function audioPublicationRows() {
  return {
    sources: (await db.query("SELECT id FROM library_sources ORDER BY id"))
      .rows,
    assets: (
      await db.query(
        "SELECT project_id, source_id FROM library_audio_assets ORDER BY project_id, source_id",
      )
    ).rows,
    objects: await store.list(""),
  };
}

it("refuses a downloaded original over MaxAudioBytes before preparation or publication", async () => {
  const before = await audioPublicationRows();
  reader.mockClear();
  prepare.mockClear();
  const oversized = Buffer.alloc(MaxAudioBytes + 1);
  reader.mockResolvedValueOnce(oversized);
  try {
    const response = await importUrl("oversized-original");
    expect(response.statusCode, response.body).toBe(413);
    expect(response.json()).toEqual({
      error: {
        code: "audio_import_failed",
        message: "This audio exceeds the import size limit.",
        retryable: false,
      },
    });
    expect(reader).toHaveBeenCalledExactlyOnceWith(sourceUrl, owner);
    expect(prepare).not.toHaveBeenCalled();
    expect(await audioPublicationRows()).toEqual(before);
  } finally {
    reader.mockReset().mockResolvedValue(fullAudio);
    prepare.mockClear();
  }
});

it.each([
  {
    code: "dns_not_public",
    phase: "dns",
    message: "The host did not resolve to a public address.",
    status: 400,
  },
  {
    code: "response_too_large",
    phase: "response",
    message: "The response exceeded the capture limit.",
    status: 413,
  },
] as const)(
  "maps reader denial $code without preparing or publishing",
  async ({ code, phase, message, status }) => {
    const before = await audioPublicationRows();
    reader.mockClear();
    prepare.mockClear();
    reader.mockRejectedValueOnce(new CaptureDenied(code, message, phase));
    try {
      const response = await importUrl("reader-" + code);
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json()).toEqual({
        error: { code: "audio_import_failed", message, retryable: false },
      });
      expect(reader).toHaveBeenCalledExactlyOnceWith(sourceUrl, owner);
      expect(prepare).not.toHaveBeenCalled();
      expect(await audioPublicationRows()).toEqual(before);
    } finally {
      reader.mockReset().mockResolvedValue(fullAudio);
      prepare.mockClear();
    }
  },
);

it("maps InvalidAudio from preparation to 422 without publishing", async () => {
  const before = await audioPublicationRows();
  const invalid = new InvalidAudio("Synthetic undecodable audio.");
  reader.mockClear();
  prepare.mockClear();
  prepare.mockRejectedValueOnce(invalid);
  try {
    const response = await importUrl("invalid-original");
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toEqual({
      error: {
        code: "audio_import_failed",
        message: invalid.message,
        retryable: false,
      },
    });
    expect(reader).toHaveBeenCalledExactlyOnceWith(sourceUrl, owner);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(fullAudio);
    expect(await audioPublicationRows()).toEqual(before);
  } finally {
    reader.mockClear();
    prepare.mockReset().mockResolvedValue({
      mimeType: "audio/wav",
      durationMs,
      peaks,
      waveformDetail,
    });
  }
});

it("refuses unsafe URLs before reader or preparation and leaves publication unchanged", async () => {
  const before = await audioPublicationRows();
  reader.mockClear();
  prepare.mockClear();
  const unsafeUrls = [
    [
      "http://127.0.0.1/private.wav",
      "Capture URLs must use a public DNS name.",
    ],
    ["http://localhost/private.wav", "Local host names cannot be captured."],
    [
      "https://audio.example.org:8443/file.wav",
      "Only ports 80 and 443 are allowed.",
    ],
    [
      "https://user:fixture@audio.example.org/file.wav",
      "Credentials are not allowed in capture URLs.",
    ],
    [
      sourceUrl + "?X-Amz-Signature=fixture",
      "Credential-shaped query parameters are not allowed.",
    ],
  ];
  for (const [url, message] of unsafeUrls) {
    const response = await importUrl("unsafe-url", url);
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({
      error: { code: "audio_import_failed", message, retryable: false },
    });
  }
  const forbidden = await importUrl("viewer-url", sourceUrl, viewer);
  expect(forbidden.statusCode, forbidden.body).toBe(403);
  expect(reader).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(await audioPublicationRows()).toEqual(before);
});

it("rejects malformed PCM previews and mismatched local identities before publication", async () => {
  const before = await audioPublicationRows();
  reader.mockClear();
  prepare.mockClear();
  const modified = (mutate: (bytes: Buffer) => void) => {
    const bytes = Buffer.from(preview);
    mutate(bytes);
    return bytes;
  };
  const invalidPreviews = [
    ["short", Buffer.alloc(43)],
    ["no samples", fixtureWav(1).subarray(0, 44)],
    ["odd samples", preview.subarray(0, -1)],
    ["over cap", fixtureWav(15_001)],
    ["wrong RIFF tag", modified((bytes) => bytes.write("RIFX", 0))],
    [
      "wrong RIFF length",
      modified((bytes) => bytes.writeUInt32LE(bytes.length - 9, 4)),
    ],
    ["wrong WAVE tag", modified((bytes) => bytes.write("NOPE", 8))],
    ["wrong fmt length", modified((bytes) => bytes.writeUInt32LE(18, 16))],
    ["non-PCM", modified((bytes) => bytes.writeUInt16LE(3, 20))],
    ["stereo", modified((bytes) => bytes.writeUInt16LE(2, 22))],
    ["wrong sample rate", modified((bytes) => bytes.writeUInt32LE(16000, 24))],
    ["wrong byte rate", modified((bytes) => bytes.writeUInt32LE(32000, 28))],
    ["wrong block align", modified((bytes) => bytes.writeUInt16LE(4, 32))],
    ["wrong bit depth", modified((bytes) => bytes.writeUInt16LE(8, 34))],
    ["wrong data tag", modified((bytes) => bytes.write("JUNK", 36))],
    [
      "wrong data length",
      modified((bytes) => bytes.writeUInt32LE(bytes.length - 46, 40)),
    ],
    ["duration mismatch", fixtureWav(14_998)],
  ] as const;
  for (const [label, bytes] of invalidPreviews) {
    const response = await importFile("bad-preview", {
      previewBase64: bytes.toString("base64"),
    });
    expect(response.statusCode, label + ": " + response.body).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: "audio_import_failed",
        message: "The audio preview is invalid. Select the file again.",
        retryable: false,
      },
    });
  }
  for (const localFile of [
    { sha256: "a".repeat(64), byteSize: fullAudio.length, format: "wav" },
    { sha256: originalSha256, byteSize: fullAudio.length, format: "mp4" },
  ]) {
    const response = await importFile("bad-identity", { localFile });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: "audio_import_failed",
        message: "Invalid original audio identity.",
        retryable: false,
      },
    });
  }
  expect(reader).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(await audioPublicationRows()).toEqual(before);
});

it.each([
  ["RIFF", 0],
  ["WAVE", 8],
  ["fmt", 12],
  ["data", 36],
] as const)(
  "rejects a high-bit %s identifier before publication",
  async (tag, offset) => {
    const before = await audioPublicationRows();
    const bytes = Buffer.from(preview);
    bytes.writeUInt8(bytes.readUInt8(offset) | 0x80, offset);
    const response = await importFile(`high-bit-${tag}`, {
      previewBase64: bytes.toString("base64"),
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: "audio_import_failed",
        message: "The audio preview is invalid. Select the file again.",
        retryable: false,
      },
    });
    expect(await audioPublicationRows()).toEqual(before);
  },
);

it("publishes only the preview for a file and saves a named Library selection", async () => {
  const response = await importFile("file-fixture");
  expect(response.statusCode, response.body).toBe(201);
  const source = response.json();
  expect(source).toMatchObject({
    kind: "audio",
    addedBy: owner,
    details: { durationMs, role: "ambience" },
  });
  expect((await importFile("file-fixture")).json()).toMatchObject({
    id: source.id,
    addedBy: owner,
  });
  expect(
    (await importFile("file-fixture", { title: "Different title" })).statusCode,
  ).toBe(409);

  const manifestPath = `${audioPath}/${source.id}`;
  const manifest = await cloud.inject({
    url: manifestPath,
    headers: auth(viewer),
  });
  expect(manifest.statusCode, manifest.body).toBe(200);
  expect(manifest.json()).toEqual({
    durationMs,
    peaks,
    playbackDurationMs: 15_000,
    mimeType: "audio/wav",
    playbackSha256: createHash("sha256").update(preview).digest("hex"),
    origin: { kind: "file", originalSha256 },
  });
  expect(
    (await cloud.inject({ url: manifestPath, headers: auth(outsider) }))
      .statusCode,
  ).toBe(403);

  // This import, like one from an app installed before #1006, sent no detail.
  const waveform = (url: string, member: string) =>
    cloud.inject({ url: url + "/waveform", headers: auth(member) });
  const older = await waveform(manifestPath, viewer);
  expect(older.statusCode, older.body).toBe(200);
  expect(older.headers["cache-control"]).toBe("private, no-store");
  expect(older.json()).toEqual({ detail: null });
  expect((await waveform(manifestPath, outsider)).statusCode).toBe(403);
  expect(
    (await importFile("file-bad-detail", { waveformDetail: "AAAA" }))
      .statusCode,
  ).toBe(400);
  const detailed = await importFile("file-detail", { waveformDetail });
  expect(detailed.statusCode, detailed.body).toBe(201);
  const detailedPath = `${audioPath}/${detailed.json().id}`;
  expect((await waveform(detailedPath, viewer)).json()).toEqual({
    detail: waveformDetail,
  });
  // The manifest an installed app parses strictly does not change.
  expect(
    (await cloud.inject({ url: detailedPath, headers: auth(viewer) })).json(),
  ).toEqual(manifest.json());

  const playback = await cloud.inject({
    url: manifestPath + "/playback",
    headers: auth(viewer),
  });
  expect(playback.statusCode).toBe(200);
  expect(playback.headers["cache-control"]).toBe("private, no-store");
  expect(playback.rawPayload).toEqual(preview);
  expect(
    (
      await cloud.inject({
        url: manifestPath + "/playback",
        headers: auth(outsider),
      })
    ).statusCode,
  ).toBe(403);

  const payload = {
    idempotencyKey: "named-audio",
    kind: "audio",
    sourceId: source.id,
    content: {
      title: "Late room tone",
      startMs: 17_000,
      endMs: 22_000,
      role: "ambience",
    },
    topics: ["Room tone", "Edit"],
  };
  const save = await cloud.inject({
    method: "POST",
    url: projectPath + "/items",
    headers: auth(owner),
    payload,
  });
  expect(save.statusCode, save.body).toBe(201);
  const listed = await cloud.inject({
    url: projectPath + "/items?kind=audio&topic=Room%20tone",
    headers: auth(viewer),
  });
  expect(listed.json()).toMatchObject([
    { content: payload.content, topics: ["Edit", "Room tone"] },
  ]);
  // New Sound clips are role-free; attribution and note use the canonical item.
  const roleless = {
    idempotencyKey: "roleless-sound-metadata",
    kind: "audio",
    sourceId: source.id,
    content: {
      title: "Named passage",
      startMs: 1000,
      endMs: 2000,
      speaker: "Synthetic speaker",
      text: "Synthetic words.",
    },
    notes: "Synthetic note",
    topics: ["Sound metadata"],
  };
  const viewerWrite = await cloud.inject({
    method: "POST",
    url: projectPath + "/items",
    headers: auth(viewer),
    payload: roleless,
  });
  expect(viewerWrite.statusCode, viewerWrite.body).toBe(403);
  const metadata = await cloud.inject({
    method: "POST",
    url: projectPath + "/items",
    headers: auth(owner),
    payload: roleless,
  });
  expect(metadata.statusCode, metadata.body).toBe(201);
  const readback = await cloud.inject({
    url: projectPath + "/items/" + metadata.json().id,
    headers: auth(viewer),
  });
  expect(readback.statusCode, readback.body).toBe(200);
  expect(readback.json()).toMatchObject({
    content: roleless.content,
    notes: roleless.notes,
    topics: roleless.topics,
  });
  expect(readback.json().content).not.toHaveProperty("role");
  const invalid = await cloud.inject({
    method: "POST",
    url: projectPath + "/items",
    headers: auth(owner),
    payload: {
      ...payload,
      idempotencyKey: "bad-bounds",
      content: { ...payload.content, endMs: durationMs + 1 },
    },
  });
  expect(invalid.statusCode, invalid.body).toBe(409);
});

it("keeps a verified public audio copy and rejects corrupted object bytes", async () => {
  const response = await cloud.inject({
    method: "POST",
    url: audioPath + "/from-url",
    headers: auth(owner),
    payload: {
      idempotencyKey: "url-fixture",
      title: "Public fixture",
      url: sourceUrl,
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  expect(reader).toHaveBeenCalledWith(sourceUrl, owner);
  expect(prepare).toHaveBeenCalledWith(fullAudio);
  const source = response.json();
  expect(source.bibliography.url?.value).toBe(sourceUrl);
  expect(source.addedBy).toBe(owner);
  expect(
    (
      await cloud.inject({
        url: projectPath + "/sources/" + source.id,
        headers: auth(viewer),
      })
    ).json(),
  ).toMatchObject({ addedBy: owner });
  const path = `${audioPath}/${source.id}/playback`;
  const playback = await cloud.inject({ url: path, headers: auth(owner) });
  expect(playback.statusCode).toBe(200);
  expect(playback.rawPayload).toEqual(fullAudio);
  store.corrupt = true;
  try {
    const corrupted = await cloud.inject({ url: path, headers: auth(owner) });
    expect(corrupted.statusCode, corrupted.body).toBe(503);
  } finally {
    store.corrupt = false;
  }
});

it("rejects oversized previews, signed URLs and unauthorized URL imports before fetching", async () => {
  reader.mockClear();
  const invalidFile = await importFile("invalid-file", {
    previewBase64: fixtureWav(16_000).toString("base64"),
  });
  expect(invalidFile.statusCode, invalidFile.body).toBe(400);
  const send = (user: string, url: string) =>
    cloud.inject({
      method: "POST",
      url: audioPath + "/from-url",
      headers: auth(user),
      payload: { idempotencyKey: "rejected-url", title: "Rejected audio", url },
    });
  expect((await send(viewer, sourceUrl)).statusCode).toBe(403);
  expect(
    (await send(owner, sourceUrl + "?X-Amz-Signature=fixture")).statusCode,
  ).toBe(400);
  expect(reader).not.toHaveBeenCalled();
});

it("does not publish a source if its stored playback cannot be verified", async () => {
  const before = await db.query(
    "SELECT id,added_by FROM library_sources ORDER BY id",
  );
  store.corrupt = true;
  try {
    const failed = await importFile("failed-storage", {
      title: "Failed storage fixture",
    });
    expect(failed.statusCode, failed.body).toBe(503);
  } finally {
    store.corrupt = false;
  }
  const sources = await cloud.inject({
    url: projectPath + "/sources?kind=audio&q=Failed%20storage%20fixture",
    headers: auth(owner),
  });
  expect(sources.statusCode, sources.body).toBe(200);
  expect(sources.json()).toEqual([]);
  expect(
    (await db.query("SELECT id,added_by FROM library_sources ORDER BY id"))
      .rows,
  ).toEqual(before.rows);
});

it("stores a role-independent claimed transcript for readers and binds it to the original", async () => {
  const source = (
    await importFile("speech-fixture", { role: undefined })
  ).json();
  const path = `${audioPath}/${source.id}/transcript`;
  const transcript: AudioSpeechTranscript = {
    audioSha256: originalSha256,
    language: "en",
    model: "fixture",
    segments: [
      { startMs: 17_000, endMs: 22_000, text: "Recorded beyond the preview" },
    ],
  };
  const lease = await claimLease(path, "file", originalSha256);
  const publish = (
    user: string,
    changes: Partial<AudioSpeechTranscript> = {},
  ) =>
    cloud.inject({
      method: "POST",
      url: path,
      headers: auth(user),
      payload: {
        mode: "file",
        lease,
        transcript: { ...transcript, ...changes },
      },
    });
  const read = (user: string) =>
    cloud.inject({ url: path, headers: auth(user) });
  expect((await read(viewer)).json()).toEqual({ transcript: null });
  expect((await publish(viewer)).statusCode).toBe(403);
  expect((await read(outsider)).statusCode).toBe(403);
  expect(
    (await publish(owner, { audioSha256: "a".repeat(64) })).statusCode,
  ).toBe(409);
  expect(
    (
      await publish(owner, {
        segments: [{ ...transcript.segments[0]!, endMs: durationMs + 1 }],
      })
    ).statusCode,
  ).toBe(409);
  const saved = await publish(owner);
  expect(saved.statusCode, saved.body).toBe(200);
  expect((await publish(owner, { model: "another-run" })).statusCode).toBe(409);
  expect((await read(viewer)).json()).toEqual({ transcript });
  const attemptedRemoteTranscription = await cloud.inject({
    method: "POST",
    url: path,
    headers: auth(owner),
    payload: { mode: "url" },
  });
  expect(attemptedRemoteTranscription.statusCode).toBe(400);
});

it("transcribes a verified public asset once without downloading the URL again", async () => {
  publicTranscriber.mockClear();
  const response = await cloud.inject({
    method: "POST",
    url: audioPath + "/from-url",
    headers: auth(owner),
    payload: {
      idempotencyKey: "public-speech-fixture",
      title: "Public speech",
      url: sourceUrl,
      role: "speech",
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const source = response.json();
  reader.mockClear();
  const path = `${audioPath}/${source.id}/transcript`;
  const transcribe = (user: string) =>
    cloud.inject({
      method: "POST",
      url: path,
      headers: auth(user),
      payload: { mode: "url" },
    });
  expect((await transcribe(viewer)).statusCode).toBe(403);
  const first = await transcribe(owner);
  expect(first.statusCode, first.body).toBe(200);
  expect((await transcribe(owner)).json()).toEqual(first.json());
  expect(publicTranscriber).toHaveBeenCalledExactlyOnceWith(
    source.id,
    fullAudio,
    durationMs,
    expect.any(AbortSignal),
  );
  expect(reader).not.toHaveBeenCalled();
});

const playbackHash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

async function storedAudioRows() {
  return {
    ...(await audioPublicationRows()),
    references: (
      await db.query(
        "SELECT * FROM library_audio_assets ORDER BY project_id, source_id",
      )
    ).rows,
  };
}

function urlSpeech(key: string, role: "speech" | "ambience" = "speech") {
  return cloud.inject({
    method: "POST",
    url: audioPath + "/from-url",
    headers: auth(owner),
    payload: { idempotencyKey: key, title: key, role, url: sourceUrl },
  });
}

function transcriptFor(audioSha256: string): AudioSpeechTranscript {
  return {
    audioSha256,
    language: "en",
    model: "phase-two-fixture",
    segments: [{ startMs: 1000, endMs: 2000, text: "Synthetic speech" }],
  };
}

it.each(["file", "url"] as const)(
  "publishes one pinned %s object and reference across sequential retries",
  async (kind) => {
    const key = "publication-retry-" + kind;
    const bytes = kind === "file" ? preview : fullAudio;
    const hash = playbackHash(bytes);
    const before = await storedAudioRows();
    const put = vi.spyOn(store, "put");
    reader.mockClear();
    prepare.mockClear();
    const send = (changed = false) =>
      kind === "file"
        ? importFile(key, changed ? { title: "Divergent retry" } : {})
        : cloud.inject({
            method: "POST",
            url: audioPath + "/from-url",
            headers: auth(owner),
            payload: {
              idempotencyKey: key,
              title: changed ? "Divergent retry" : key,
              url: "https://AUDIO.example.org/room-tone.wav#fragment",
            },
          });
    try {
      const first = await send();
      expect(first.statusCode, first.body).toBe(201);
      const source = first.json<{ id: string }>();
      const projectId = projectPath.split("/").at(-1)!;
      const objectKey = `projects/${projectId}/library/audio/${source.id}/${hash}`;
      const expected = {
        durationMs,
        peaks,
        playbackDurationMs: kind === "file" ? 15_000 : durationMs,
        mimeType: "audio/wav",
        playbackSha256: hash,
        origin: kind === "file" ? { kind, originalSha256 } : { kind },
      };
      const published = await storedAudioRows();
      expect(published.sources).toHaveLength(before.sources.length + 1);
      expect(published.references).toHaveLength(before.references.length + 1);
      expect(published.objects).toEqual([...before.objects, objectKey].sort());
      const pinned = await db.query<{
        object_version_id: string;
        manifest: unknown;
        playback_sha256: string;
        mime_type: string;
        byte_size: number;
      }>(
        "SELECT object_version_id, manifest, playback_sha256, mime_type, byte_size FROM library_audio_assets WHERE project_id=$1 AND source_id=$2",
        [projectId, source.id],
      );
      expect(pinned.rows).toEqual([
        {
          object_version_id: expect.any(String),
          manifest: expected,
          playback_sha256: hash,
          mime_type: "audio/wav",
          byte_size: bytes.length,
        },
      ]);
      const object = await store.get(
        objectKey,
        pinned.rows[0]!.object_version_id,
      );
      expect(object).toMatchObject({
        key: objectKey,
        sha256: hash,
        contentType: "audio/wav",
        bytes: Uint8Array.from(bytes),
      });

      const replay = await send();
      expect(replay.statusCode, replay.body).toBe(201);
      expect(replay.json()).toEqual(first.json());
      const conflict = await send(true);
      expect(conflict.statusCode, conflict.body).toBe(409);
      expect(conflict.json()).toMatchObject({
        error: { code: "conflict", retryable: false },
      });
      expect(await storedAudioRows()).toEqual(published);
      expect(put).toHaveBeenCalledTimes(1);
      if (kind === "url") {
        expect(first.json().bibliography.url.value).toBe(sourceUrl);
        expect(reader.mock.calls).toEqual([
          [sourceUrl, owner],
          [sourceUrl, owner],
          [sourceUrl, owner],
        ]);
        expect(prepare).toHaveBeenCalledTimes(3);
      } else {
        expect(reader).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
      }
      const path = audioPath + "/" + source.id;
      const manifest = await cloud.inject({ url: path, headers: auth(viewer) });
      expect(manifest.statusCode, manifest.body).toBe(200);
      expect(manifest.headers["cache-control"]).toBe("private, no-store");
      expect(manifest.json()).toEqual(expected);
      const playback = await cloud.inject({
        url: path + "/playback",
        headers: auth(viewer),
      });
      expect(playback.statusCode).toBe(200);
      expect(playback.headers["cache-control"]).toBe("private, no-store");
      expect(playback.headers["x-content-type-options"]).toBe("nosniff");
      expect(playback.headers["content-type"]).toBe("audio/wav");
      expect(playback.rawPayload).toEqual(bytes);
    } finally {
      put.mockRestore();
    }
  },
);

async function claimLease(
  path: string,
  origin: "file" | "url",
  audioSha256: string,
  retry = false,
): Promise<AudioTranscriptLease> {
  const claimed = await cloud.inject({
    method: "POST",
    url: path + "/claim",
    headers: auth(owner),
    payload: { origin, audioSha256, durationMs, retry },
  });
  expect(claimed.statusCode, claimed.body).toBe(200);
  const lease = AudioTranscriptClaimSchema.parse(claimed.json()).lease;
  expect(lease).not.toBeNull();
  return lease!;
}

it("finishes a transcript after the person leaves the page, unless the host stops", async () => {
  const imported = await urlSpeech("left-the-page");
  const path = `${audioPath}/${imported.json<{ id: string }>().id}/transcript`;
  const words = transcriptFor(playbackHash(fullAudio));
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | undefined;
  publicTranscriber.mockImplementationOnce(
    async (
      _source: string,
      _bytes: Buffer,
      _ms?: number,
      work?: AbortSignal,
    ) => {
      signal = work;
      started();
      await pending;
      return words;
    },
  );
  const origin = await cloud.listen({ host: "127.0.0.1", port: 0 });
  const page = new AbortController();
  const request = fetch(origin + path, {
    method: "POST",
    headers: { ...auth(owner), "content-type": "application/json" },
    body: JSON.stringify({ mode: "url" }),
    signal: page.signal,
  }).catch((error: unknown) => error);
  await entered;
  page.abort();
  expect(await request).toBeInstanceOf(Error);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(signal?.aborted).toBe(false);
  finish();
  await vi.waitFor(async () =>
    expect(
      (await cloud.inject({ url: path, headers: auth(viewer) })).json(),
    ).toEqual({ transcript: words }),
  );
});

it("keeps the words an older app already recognized, without replacing any", async () => {
  const imported = await urlSpeech("older-app-words");
  const path = `${audioPath}/${imported.json<{ id: string }>().id}/transcript`;
  const words = transcriptFor(playbackHash(fullAudio));
  const post = (payload: object, user = owner, suffix = "") =>
    cloud.inject({
      method: "POST",
      url: path + suffix,
      headers: auth(user),
      payload,
    });
  const older = { mode: "kept_audio", transcript: words };
  expect((await post(older, viewer)).statusCode).toBe(403);
  expect((await post({ ...older, mode: "file" })).statusCode).toBe(409);
  // Another device is already writing the words out.
  const claimed = await post(
    { origin: "url", audioSha256: words.audioSha256, durationMs },
    owner,
    "/claim",
  );
  const { lease } = claimed.json();
  expect((await post(older)).statusCode).toBe(409);
  expect(
    (await post({ ...lease, outcome: "unavailable" }, owner, "/complete"))
      .statusCode,
  ).toBe(200);
  const kept = await post(older);
  expect(kept.statusCode, kept.body).toBe(200);
  expect(kept.json()).toEqual(words);
  const again = await post({
    ...older,
    transcript: { ...words, model: "another-model" },
  });
  expect(again.json()).toEqual(words);
});

it.each(["file", "kept_audio", "url"] as const)(
  "binds %s transcript mode to verified speech and preserves the first transcript",
  async (mode) => {
    const isFile = mode === "file";
    const imported = isFile
      ? await importFile("transcript-mode-file", { role: "speech" })
      : await urlSpeech("transcript-mode-" + mode);
    expect(imported.statusCode, imported.body).toBe(201);
    const sourceId = imported.json<{ id: string }>().id;
    const path = audioPath + "/" + sourceId + "/transcript";
    const expected = transcriptFor(
      isFile ? originalSha256 : playbackHash(fullAudio),
    );
    const post = (payload: object, user = owner) =>
      cloud.inject({ method: "POST", url: path, headers: auth(user), payload });
    const read = () => cloud.inject({ url: path, headers: auth(viewer) });
    // Use a separate claim for guard tests even for host mode, then explicitly
    // defer it before the host acquires its own lease.
    const lease = await claimLease(
      path,
      isFile ? "file" : "url",
      expected.audioSha256,
    );
    const payload =
      mode === "url" ? { mode } : { mode, lease, transcript: expected };
    const before = await storedAudioRows();
    const empty = await read();
    expect(empty.statusCode, empty.body).toBe(200);
    expect(empty.headers["cache-control"]).toBe("private, no-store");
    expect(empty.json()).toEqual({ transcript: null });
    publicTranscriber.mockClear();
    reader.mockClear();
    prepare.mockClear();
    expect((await post(payload, viewer)).statusCode).toBe(403);
    for (const wrong of [
      { mode: isFile ? "kept_audio" : "file", lease, transcript: expected },
      {
        mode: isFile ? "file" : "kept_audio",
        lease,
        transcript: { ...expected, audioSha256: "a".repeat(64) },
      },
      {
        mode: isFile ? "file" : "kept_audio",
        lease,
        transcript: {
          ...expected,
          segments: [{ ...expected.segments[0]!, endMs: durationMs + 1 }],
        },
      },
    ]) {
      const refused = await post(wrong);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toEqual({
        error: {
          code: "conflict",
          message: "The transcript does not match this audio source.",
          retryable: false,
        },
      });
    }
    const malformed = await post({ mode: "url", transcript: expected });
    expect(malformed.statusCode, malformed.body).toBe(400);
    expect(malformed.json()).toMatchObject({
      error: { code: "invalid_request" },
    });
    expect(await storedAudioRows()).toEqual(before);
    expect(publicTranscriber).not.toHaveBeenCalled();
    if (mode === "url") {
      const deferred = await cloud.inject({
        method: "POST",
        url: path + "/complete",
        headers: auth(owner),
        payload: { ...lease, outcome: "deferred" },
      });
      expect(deferred.statusCode, deferred.body).toBe(200);
    }
    const saved = await post(payload);
    const accepted =
      mode === "url"
        ? {
            ...expected,
            model: "fixture",
            segments: [
              { startMs: 1000, endMs: 2000, text: "Public speech fixture" },
            ],
          }
        : expected;
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.headers["cache-control"]).toBe("private, no-store");
    expect(saved.json()).toEqual(accepted);
    const after = await storedAudioRows();
    const replay = await post(
      mode === "url"
        ? payload
        : { mode, lease, transcript: { ...expected, model: "replacement" } },
    );
    expect(replay.statusCode, replay.body).toBe(mode === "url" ? 200 : 409);
    if (mode === "url") expect(replay.json()).toEqual(accepted);
    const fetched = await read();
    expect(fetched.statusCode, fetched.body).toBe(200);
    expect(fetched.headers["cache-control"]).toBe("private, no-store");
    expect(fetched.json()).toEqual({ transcript: accepted });
    expect(await storedAudioRows()).toEqual(after);
    expect(after.sources).toEqual(before.sources);
    expect(after.objects).toEqual(before.objects);
    expect(
      (
        await db.query(
          "SELECT speech_transcript FROM library_audio_assets WHERE source_id=$1",
          [sourceId],
        )
      ).rows,
    ).toEqual([{ speech_transcript: accepted }]);
    if (mode === "url") {
      expect(publicTranscriber).toHaveBeenCalledExactlyOnceWith(
        sourceId,
        fullAudio,
        durationMs,
        expect.any(AbortSignal),
      );
    } else {
      expect(publicTranscriber).not.toHaveBeenCalled();
    }
    expect(reader).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  },
);

it("refuses a real foreign source inside a project the caller owns", async () => {
  const imported = await urlSpeech("foreign-speech");
  expect(imported.statusCode, imported.body).toBe(201);
  const sourceId = imported.json<{ id: string }>().id;
  const other = await cloud.inject({
    method: "POST",
    url: "/api/projects",
    headers: auth(outsider),
    payload: { name: "Independent audio project" },
  });
  expect(other.statusCode, other.body).toBe(201);
  const otherPath = "/api/projects/" + other.json<{ id: string }>().id;
  const ownProject = await cloud.inject({
    url: otherPath + "/sources",
    headers: auth(outsider),
  });
  expect(ownProject.statusCode, ownProject.body).toBe(200);
  const path = otherPath + "/audio/" + sourceId;
  const before = await storedAudioRows();
  publicTranscriber.mockClear();
  reader.mockClear();
  prepare.mockClear();
  const get = vi.spyOn(store, "get");
  try {
    for (const suffix of [
      "",
      "/playback",
      "/transcript",
      "/transcript/status",
    ]) {
      const response = await cloud.inject({
        url: path + suffix,
        headers: auth(outsider),
      });
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json()).toMatchObject({
        error: { code: "not_found", retryable: false },
      });
    }
    for (const payload of [
      { mode: "url" },
      {
        mode: "kept_audio",
        lease: {
          origin: "url",
          audioSha256: playbackHash(fullAudio),
          durationMs,
          token: randomUUID(),
        },
        transcript: transcriptFor(playbackHash(fullAudio)),
      },
      {
        mode: "file",
        lease: {
          origin: "file",
          audioSha256: originalSha256,
          durationMs,
          token: randomUUID(),
        },
        transcript: transcriptFor(originalSha256),
      },
    ]) {
      const response = await cloud.inject({
        method: "POST",
        url: path + "/transcript",
        headers: auth(outsider),
        payload,
      });
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json()).toMatchObject({
        error: { code: "not_found", retryable: false },
      });
    }
    expect(get).not.toHaveBeenCalled();
    expect(publicTranscriber).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(await storedAudioRows()).toEqual(before);
  } finally {
    get.mockRestore();
  }
  const original = await cloud.inject({
    url: audioPath + "/" + sourceId + "/transcript",
    headers: auth(owner),
  });
  expect(original.statusCode, original.body).toBe(200);
  expect(original.json()).toEqual({ transcript: null });
});

it("refuses remote transcription of a file and missing transcriber", async () => {
  const file = await importFile("remote-file-refusal", { role: "speech" });
  const speech = await urlSpeech("remote-unavailable");
  for (const response of [file, speech])
    expect(response.statusCode, response.body).toBe(201);
  const noTranscriber = createCloudApi({
    catalog: new SharedProjectCatalog(db, store),
    authenticate: authenticateDevBearer,
    publicAudioReader: reader,
    publicAudioPreparation: prepare,
  });
  const before = await storedAudioRows();
  publicTranscriber.mockClear();
  reader.mockClear();
  prepare.mockClear();
  const get = vi.spyOn(store, "get");
  try {
    for (const [app, imported, status, message] of [
      [
        cloud,
        file,
        400,
        "Relink the original in the workstation app to transcribe this file.",
      ],
      [
        noTranscriber,
        speech,
        503,
        "Local Whisper is unavailable on the Research host.",
      ],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url:
          audioPath + "/" + imported.json<{ id: string }>().id + "/transcript",
        headers: auth(owner),
        payload: { mode: "url" },
      });
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json()).toEqual({
        error: {
          // The Sound screen tells this apart from a recognizer that failed.
          code: status === 503 ? "no_recognizer" : "audio_import_failed",
          message,
          retryable: status === 503,
        },
      });
    }
    expect(get).not.toHaveBeenCalled();
    expect(publicTranscriber).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(await storedAudioRows()).toEqual(before);
  } finally {
    get.mockRestore();
    await noTranscriber.close();
  }
});

it("refuses a valid by-reference audio registration in pilot mode before publication", async () => {
  // Only test the route's browserAuth presence gate here; real cookie/CSRF
  // authentication is exercised by the browser-auth routes regression.
  const pilot = createCloudApi({
    catalog: new SharedProjectCatalog(db, store),
    authenticate: authenticateDevBearer,
    publicAudioReader: reader,
    publicAudioPreparation: prepare,
    browserAuth: {
      routes() {},
      async register() {
        throw new Error("Unexpected registration");
      },
    },
  });
  const payload = {
    idempotencyKey: "pilot-audio-valid-preview",
    title: "Pilot audio fixture",
    role: "speech",
    originalSha256: playbackHash(fullAudio),
    durationMs,
    peaks,
    previewBase64: preview.toString("base64"),
  };
  const localFile = {
    sha256: payload.originalSha256,
    byteSize: fullAudio.length,
    format: "wav",
  };
  const before = await storedAudioRows();
  const put = vi.spyOn(store, "put");
  reader.mockClear();
  prepare.mockClear();
  try {
    const refused = await pilot.inject({
      method: "POST",
      url: audioPath + "/from-file",
      headers: auth(owner),
      payload: { ...payload, localFile },
    });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toEqual({
      error: {
        code: "local_files_unavailable_in_pilot",
        message:
          "Registering or relinking files by reference is unavailable in the pilot.",
        retryable: false,
      },
    });
    expect(put).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(await storedAudioRows()).toEqual(before);
    // The same valid preview without a by-reference identity remains allowed.
    const allowed = await pilot.inject({
      method: "POST",
      url: audioPath + "/from-file",
      headers: auth(owner),
      payload,
    });
    expect(allowed.statusCode, allowed.body).toBe(201);
    expect(put).toHaveBeenCalledTimes(1);
  } finally {
    put.mockRestore();
    await pilot.close();
  }
});

it("claims before host recognition, does not run it twice, and durably distinguishes no speech from failure", async () => {
  const imported = await urlSpeech("automatic-role-independent", "ambience");
  expect(imported.statusCode, imported.body).toBe(201);
  const path =
    audioPath + "/" + imported.json<{ id: string }>().id + "/transcript";
  const identity = {
    origin: "url",
    audioSha256: playbackHash(fullAudio),
    durationMs,
  };
  const post = (url: string, payload: object, user = owner) =>
    cloud.inject({
      method: "POST",
      url: path + url,
      headers: auth(user),
      payload,
    });
  const status = async () =>
    (
      await cloud.inject({ url: path + "/status", headers: auth(viewer) })
    ).json();
  expect(await status()).toEqual({
    state: "pending",
    attempt: 0,
    active: false,
  });
  expect((await post("/claim", identity, viewer)).statusCode).toBe(403);
  expect(
    (
      await post("", {
        mode: "kept_audio",
        transcript: transcriptFor("a".repeat(64)),
      })
    ).statusCode,
  ).toBe(409);
  publicTranscriber.mockClear();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  publicTranscriber.mockImplementationOnce(async (_sourceId, bytes) => {
    started();
    await pending;
    throw new LibraryAudioNoSpeech(playbackHash(bytes));
  });
  // Fastify's injection thenable starts only when awaited.
  const first = Promise.resolve(post("", { mode: "url" }));
  await entered;
  try {
    expect(await status()).toEqual({
      state: "pending",
      attempt: 1,
      active: true,
    });
    const second = await post("/claim", identity);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toEqual({
      status: { state: "pending", attempt: 1, active: true },
      lease: null,
    });
    expect(publicTranscriber).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    const complete = await first;
    expect(complete.statusCode, complete.body).toBe(200);
  }
  expect(await status()).toEqual({
    state: "no_speech",
    attempt: 1,
    active: false,
  });
  expect((await post("/claim", { ...identity, retry: true })).json()).toEqual({
    status: { state: "no_speech", attempt: 1, active: false },
    lease: null,
  });
  expect((await post("", { mode: "url", retry: true })).statusCode).toBe(200);
  expect(publicTranscriber).toHaveBeenCalledTimes(1);

  const failureSource = await urlSpeech(
    "automatic-recognition-failure",
    "ambience",
  );
  expect(failureSource.statusCode, failureSource.body).toBe(201);
  const failurePath =
    audioPath + "/" + failureSource.json<{ id: string }>().id + "/transcript";
  const retryHost = (retry = false) =>
    cloud.inject({
      method: "POST",
      url: failurePath,
      headers: auth(owner),
      payload: { mode: "url", retry },
    });
  publicTranscriber.mockImplementationOnce(async () => {
    throw new LibraryAudioSpeechError(422, "Synthetic recognition failed.");
  });
  expect((await retryHost()).statusCode).toBe(422);
  const failed = await cloud.inject({
    url: failurePath + "/status",
    headers: auth(viewer),
  });
  expect(failed.json()).toEqual({
    state: "unavailable",
    attempt: 1,
    active: false,
  });
  expect((await retryHost()).statusCode).toBe(202);
  expect(publicTranscriber).toHaveBeenCalledTimes(2);
  expect((await retryHost(true)).statusCode).toBe(200);
  expect(publicTranscriber).toHaveBeenCalledTimes(3);
});
