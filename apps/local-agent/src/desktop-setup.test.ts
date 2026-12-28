import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  rmdirSync,
  realpathSync,
  renameSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalArtifactLocatorRepository,
  LocalDesktopSetupRepository,
  clearVerifiedTranscriptCache,
  LocalTranscriptCacheAuthorizationRepository,
  openLocalDatabase,
  runLocalMigrations,
} from "@research-video/db-local";
import type { MediaCommandRunner } from "@research-video/media";

import {
  DesktopSetupValidationError,
  LocalDesktopSetupService,
  managedExportsFolder,
  recommendedToolCandidates,
  type DesktopSetupStatfs,
  type RecommendedToolCandidate,
} from "./desktop-setup.ts";

import {
  captureWorkingFilesRoot,
  clearWorkingFiles,
  measureWorkingFiles,
  WorkingFilesUnavailableError,
} from "./working-files.ts";
import { createLocalAgent } from "./app.ts";
import { LocalArtifactLocatorService } from "./artifact-locators.ts";
import { LocalRuntimeCoordinator } from "./local-runtime.ts";

const directories = new Set<string>();
const now = () => new Date("2026-08-23T12:00:00.000Z");

it("refuses an output folder change during export and drains only after an idle activation", async () => {
  const { root, database, repository, service } = fixture();
  const runtime = new LocalRuntimeCoordinator(() => ({
    pendingAcceptance: 0,
    accepted: 0,
    executing: 0,
    complete: 0,
    failed: 0,
    canceled: 0,
    needsAttention: 0,
    recoveryRequired: 0,
    activeSourceLifecycleCount: 0,
  }));
  const previous = join(root, "previous");
  const next = join(root, "next");
  mkdirSync(previous);
  mkdirSync(next);
  await service.selectRoot({ target: "output_root", absolutePath: previous });
  const secret = "s".repeat(64);
  const native = "n".repeat(64);
  const app = createLocalAgent({
    desktopSession: { secret, origin: "rvc://app" },
    desktopNativeActionSecret: native,
    desktopSetup: service,
    runtime,
  });
  const choose = (path: string) =>
    app.inject({
      method: "POST",
      url: "/api/desktop-setup/native-selection",
      headers: {
        origin: "rvc://app",
        "x-research-video-session": secret,
        "x-research-video-native-action": native,
      },
      payload: { target: "output_root", path },
    });
  try {
    const exportWork = runtime.beginOperation("export");
    const refused = await choose(next);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: { code: "runtime_operation_conflict" },
    });
    expect(runtime.isDraining()).toBe(false);
    expect(
      repository.getTrustedActiveComponentReference("output_root")
        ?.absolutePath,
    ).toBe(previous);
    exportWork.finish();

    const missing = await choose(join(root, "missing"));
    expect(missing.statusCode).toBe(400);
    expect(runtime.isDraining()).toBe(false);

    const selected = await choose(next);
    expect(selected.statusCode).toBe(200);
    expect(selected.body).not.toContain(root);
    expect(
      repository.getTrustedActiveComponentReference("output_root")
        ?.absolutePath,
    ).toBe(next);
    expect(statSync(managedExportsFolder(next)).isDirectory()).toBe(true);
    expect(runtime.getQuiescence()).toMatchObject({
      draining: true,
      safeToStop: true,
    });
    expect(() => runtime.beginOperation("export")).toThrow(/draining/);
  } finally {
    await app.close();
    database.close();
  }
});

it("refuses a recreated managed export folder before saving and keeps the prior artifact root", async () => {
  const { root, database, repository } = fixture();
  try {
    const previous = join(root, "previous");
    const selected = join(root, "selected");
    mkdirSync(previous);
    mkdirSync(selected);
    const managed = managedExportsFolder(selected);
    mkdirSync(managed);
    const artifactRepository = new LocalArtifactLocatorRepository(database);
    const locators = new LocalArtifactLocatorService(artifactRepository);
    const platform = process.platform === "win32" ? "windows" : "posix";
    const artifactRoot = await locators.configureRoot({
      label: "Managed exports",
      absolutePath: managed,
      platform,
    });
    const service = new LocalDesktopSetupService(repository, {
      checkManagedExportRoot: (absolutePath) =>
        locators.checkRootCompatibility({ platform, absolutePath }),
    });
    await service.selectRoot({ target: "output_root", absolutePath: previous });
    const before = artifactRepository.getRoot(artifactRoot.id);
    renameSync(managed, managed + " moved");
    mkdirSync(managed);

    const activate = vi.fn();
    await expect(
      service.selectRoot(
        { target: "output_root", absolutePath: selected },
        activate,
      ),
    ).rejects.toMatchObject({ code: "invalid_root", statusCode: 400 });
    expect(activate).not.toHaveBeenCalled();
    expect(service.getTrustedRuntimeConfig().outputRoot).toBe(previous);
    expect(artifactRepository.getRoot(artifactRoot.id)).toEqual(before);
    expect(locators.listRoots()).toEqual([artifactRoot]);
  } finally {
    database.close();
  }
});

afterEach(() => {
  for (const directory of directories)
    rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

function fixture(
  options: {
    runner?: MediaCommandRunner;
    statfs?: DesktopSetupStatfs;
    useRealStatfs?: boolean;
    measuredOperationBytes?: (target: "output_root" | "cache_root") => number;
    recommendedRoots?: () => { outputRoot: string; cacheRoot: string };
    recommendedToolCandidates?: (
      target: "ffmpeg" | "ffprobe" | "yt_dlp" | "whisper_cli",
    ) => readonly RecommendedToolCandidate[];
    exportWorkerStatus?: () => {
      available: boolean;
      issue?: "authentication_required" | "cloud_unavailable";
    };
  } = {},
) {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "desktop-setup-"));
  directories.add(temporaryRoot);
  const root = realpathSync(temporaryRoot);
  const database = openLocalDatabase(join(root, "local.sqlite"));
  runLocalMigrations(database);
  const repository = new LocalDesktopSetupRepository(database, now);
  const workingFiles = join(root, "actual-transcript-cache");
  mkdirSync(workingFiles);
  const workingFilesRoot = captureWorkingFilesRoot(workingFiles);
  return {
    root,
    workingFiles,
    workingFilesRoot,
    database,
    repository,
    service: new LocalDesktopSetupService(repository, {
      ...(options.runner ? { commandRunner: options.runner } : {}),
      ...(!options.useRealStatfs
        ? {
            statfs:
              options.statfs ??
              (async () => ({ bavail: 32n * 1024n * 1024n, bsize: 1024n })),
          }
        : {}),
      ...(options.measuredOperationBytes
        ? { measuredOperationBytes: options.measuredOperationBytes }
        : {}),
      ...(options.recommendedRoots
        ? { recommendedRoots: options.recommendedRoots }
        : {}),
      ...(options.recommendedToolCandidates
        ? { recommendedToolCandidates: options.recommendedToolCandidates }
        : {}),
      ...(options.exportWorkerStatus
        ? { exportWorkerStatus: options.exportWorkerStatus }
        : {}),
      now,
      workingFilesRoot,
      invalidateWorkingFiles: () => clearVerifiedTranscriptCache(database),
    }),
  };
}

function executable(root: string, name: string) {
  const path = join(root, name);
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function capableRunner(): MediaCommandRunner {
  return {
    run: vi.fn(async (_executable, args) => {
      if (args.includes("-encoders")) {
        return {
          stdout:
            " V..... libx264\n V..... libx265\n V..... prores_ks\n A..... aac\n A..... pcm_s16le\n S..... mov_text\n S..... srt\n",
          stderr: "",
        };
      }
      if (args.includes("-muxers"))
        return { stdout: " E mp4\n E matroska\n E mov\n", stderr: "" };
      if (args.includes("-filters"))
        return { stdout: " .. scale\n .. fps\n", stderr: "" };
      if (args.includes("-show_program_version")) {
        return {
          stdout: JSON.stringify({ program_version: { version: "8.1" } }),
          stderr: "",
        };
      }
      if (args.includes("--help")) {
        return args.includes("--ignore-config")
          ? { stdout: "--simulate\n--dump-single-json\n", stderr: "" }
          : {
              stdout: "-m FNAME, --model FNAME\n-f FNAME, --file FNAME\n",
              stderr: "",
            };
      }
      if (args.includes("--version"))
        return { stdout: "2026.08.23\n", stderr: "" };
      return { stdout: "ffmpeg version 8.1.2\n", stderr: "" };
    }),
  };
}

function recommendedToolFixture(root: string) {
  mkdirSync(root, { recursive: true });
  const bin = join(root, "bin");
  const cellar = join(root, "Cellar");
  mkdirSync(bin);
  mkdirSync(cellar);
  const names = {
    ffmpeg: "ffmpeg",
    ffprobe: "ffprobe",
    yt_dlp: "yt-dlp",
    whisper_cli: "whisper-cli",
  } as const;
  const canonical = {} as Record<keyof typeof names, string>;
  const candidates = {} as Record<
    keyof typeof names,
    RecommendedToolCandidate[]
  >;
  for (const [target, name] of Object.entries(names) as Array<
    [keyof typeof names, string]
  >) {
    const versionRoot = join(cellar, `${name}-version`, "bin");
    mkdirSync(versionRoot, { recursive: true });
    canonical[target] = executable(versionRoot, name);
    const entrypoint = join(bin, name);
    symlinkSync(canonical[target], entrypoint);
    candidates[target] = [{ entrypoint, allowedCanonicalRoots: [cellar] }];
  }
  return {
    canonical,
    candidates: (target: keyof typeof names) => candidates[target],
  };
}

describe("local desktop setup service", () => {
  it("keeps Intel, Apple-Silicon, and app-owned entrypoints closed and deterministic", () => {
    expect(
      recommendedToolCandidates(
        "yt_dlp",
        "/Applications/Research Video Clips/tools",
      ),
    ).toEqual([
      {
        entrypoint: "/usr/local/bin/yt-dlp",
        allowedCanonicalRoots: ["/usr/local/bin", "/usr/local/Cellar"],
      },
      {
        entrypoint: "/opt/homebrew/bin/yt-dlp",
        allowedCanonicalRoots: ["/opt/homebrew/bin", "/opt/homebrew/Cellar"],
      },
      {
        entrypoint: "/Applications/Research Video Clips/tools/yt-dlp",
        allowedCanonicalRoots: ["/Applications/Research Video Clips/tools"],
      },
    ]);
  });

  it("proposes and applies path-free recommended roots and canonical tool targets", async () => {
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), "desktop-recommended-")),
    );
    directories.add(base);
    const outputParent = join(base, "Movies");
    const cacheParent = join(base, "Caches");
    mkdirSync(outputParent);
    mkdirSync(cacheParent);
    const outputRoot = join(outputParent, "Research Video Clips Exports");
    const cacheRoot = join(cacheParent, "Research Video Clips");
    const tools = recommendedToolFixture(base);
    const { service, repository } = fixture({
      runner: capableRunner(),
      recommendedRoots: () => ({ outputRoot, cacheRoot }),
      recommendedToolCandidates: tools.candidates,
    });
    const model = { displayName: "Whisper large-v3-turbo", byteSize: 123 };

    const proposed = await service.checkRecommendedSetup(model);
    expect(proposed).toMatchObject({
      state: "ready_to_setup",
      roots: [
        { target: "output_root", state: "will_create" },
        { target: "cache_root", state: "will_create" },
      ],
      tools: [
        { target: "ffmpeg", state: "detected" },
        { target: "ffprobe", state: "detected" },
        { target: "yt_dlp", state: "detected" },
        { target: "whisper_cli", state: "detected" },
      ],
      model: { state: "download_required" },
    });
    expect(JSON.stringify(proposed)).not.toContain(base);

    const completed = await service.applyRecommendedSetup(model);
    expect(completed.state).toBe("completed");
    expect(repository.getSetup()).toMatchObject({
      workerEnabled: true,
      captionProvider: "yt_dlp",
      mediaProvider: "yt_dlp_audio",
      exportSourceProvider: "yt_dlp",
      speechToTextProvider: "whisper_cpp",
      rightsAcknowledged: false,
      privacyAcknowledged: false,
    });
    for (const target of [
      "ffmpeg",
      "ffprobe",
      "yt_dlp",
      "whisper_cli",
    ] as const) {
      expect(
        repository.getTrustedActiveComponentReference(target)?.absolutePath,
      ).toBe(tools.canonical[target]);
    }
    expect(
      repository.getTrustedActiveComponentReference("output_root")
        ?.absolutePath,
    ).toBe(outputRoot);
    expect(
      repository.getTrustedActiveComponentReference("cache_root")?.absolutePath,
    ).toBe(cacheRoot);
    expect(JSON.stringify(service.getSnapshot())).not.toContain(base);
  });

  it("uses deterministic closed candidates and ignores broken, looping, and escaped links", async () => {
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), "desktop-discovery-")),
    );
    directories.add(base);
    const approved = join(base, "approved");
    const outside = join(base, "outside");
    const entries = join(base, "entries");
    mkdirSync(approved);
    mkdirSync(outside);
    mkdirSync(entries);
    const preferred = executable(approved, "preferred-ffmpeg");
    const duplicate = executable(approved, "duplicate-ffmpeg");
    const escaped = executable(outside, "escaped-ffmpeg");
    const broken = join(entries, "broken");
    const loopA = join(entries, "loop-a");
    const loopB = join(entries, "loop-b");
    const escapedLink = join(entries, "escaped");
    const preferredLink = join(entries, "preferred");
    const duplicateLink = join(entries, "duplicate");
    symlinkSync(join(approved, "missing"), broken);
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    symlinkSync(escaped, escapedLink);
    symlinkSync(preferred, preferredLink);
    symlinkSync(duplicate, duplicateLink);
    const toolSet = recommendedToolFixture(join(base, "other-tools"));
    const outputParent = join(base, "Movies");
    const cacheParent = join(base, "Caches");
    mkdirSync(outputParent);
    mkdirSync(cacheParent);
    const candidates = (
      target: "ffmpeg" | "ffprobe" | "yt_dlp" | "whisper_cli",
    ) =>
      target === "ffmpeg"
        ? [broken, loopA, escapedLink, preferredLink, duplicateLink].map(
            (entrypoint) => ({ entrypoint, allowedCanonicalRoots: [approved] }),
          )
        : toolSet.candidates(target);
    const { service, repository } = fixture({
      runner: capableRunner(),
      recommendedRoots: () => ({
        outputRoot: join(outputParent, "Exports"),
        cacheRoot: join(cacheParent, "Cache"),
      }),
      recommendedToolCandidates: candidates,
    });

    await service.applyRecommendedSetup({
      displayName: "Whisper",
      byteSize: 4,
    });
    expect(
      repository.getTrustedActiveComponentReference("ffmpeg")?.absolutePath,
    ).toBe(preferred);
  });

  it("preserves prior tools and existing folder content when re-detection fails", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-preserve-")));
    directories.add(base);
    const { service, repository } = fixture({ runner: capableRunner() });
    const prior = executable(base, "prior-ffmpeg");
    await service.selectTool({ target: "ffmpeg", absolutePath: prior });
    const priorId = repository.getTrustedActiveComponentReference("ffmpeg")?.id;
    const outputRoot = join(base, "existing-output");
    const cacheRoot = join(base, "existing-cache");
    mkdirSync(outputRoot);
    mkdirSync(cacheRoot);
    writeFileSync(join(outputRoot, "keep.txt"), "preserve me");

    const missingCandidate = join(base, "missing-ffmpeg");
    const failing = new LocalDesktopSetupService(repository, {
      commandRunner: capableRunner(),
      recommendedRoots: () => ({ outputRoot, cacheRoot }),
      recommendedToolCandidates: () => [
        { entrypoint: missingCandidate, allowedCanonicalRoots: [base] },
      ],
      now,
    });
    await expect(
      failing.applyRecommendedSetup({ displayName: "Whisper", byteSize: 4 }),
    ).rejects.toMatchObject({ code: "invalid_tool" });
    expect(repository.getTrustedActiveComponentReference("ffmpeg")?.id).toBe(
      priorId,
    );
    expect(() =>
      writeFileSync(join(outputRoot, "keep.txt"), "still here"),
    ).not.toThrow();
  });

  it("keeps valid advanced roots and tools when completing missing recommended setup", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-mixed-")));
    directories.add(base);
    const customOutput = join(base, "custom-output");
    const customFfmpeg = executable(base, "custom-ffmpeg");
    mkdirSync(customOutput);
    const toolSet = recommendedToolFixture(join(base, "recommended-tools"));
    const { service, repository } = fixture({
      runner: capableRunner(),
      recommendedRoots: () => ({
        outputRoot: join(base, "recommended-output"),
        cacheRoot: join(base, "recommended-cache"),
      }),
      recommendedToolCandidates: toolSet.candidates,
    });
    await service.selectRoot({
      target: "output_root",
      absolutePath: customOutput,
    });
    await service.selectTool({
      target: "ffmpeg",
      absolutePath: customFfmpeg,
    });
    const outputId =
      repository.getTrustedActiveComponentReference("output_root")?.id;

    await service.applyRecommendedSetup({
      displayName: "Whisper",
      byteSize: 4,
    });

    expect(
      repository.getTrustedActiveComponentReference("output_root")?.id,
    ).toBe(outputId);
    expect(
      repository.getTrustedActiveComponentReference("ffmpeg")?.absolutePath,
    ).toBe(customFfmpeg);
    expect(
      repository.getTrustedActiveComponentReference("cache_root")?.absolutePath,
    ).toBe(join(base, "recommended-cache"));
  });

  it("rejects a canonical target replacement race and preserves the prior active reference", async () => {
    const { root, service, repository } = fixture({ runner: capableRunner() });
    const prior = executable(root, "ffmpeg-prior");
    await service.selectTool({ target: "ffmpeg", absolutePath: prior });
    const priorId = repository.getTrustedActiveComponentReference("ffmpeg")?.id;
    const replacement = executable(root, "ffmpeg-replacement");
    const base = capableRunner();
    let changed = false;
    const racing = new LocalDesktopSetupService(repository, {
      commandRunner: {
        run: vi.fn(async (path, args, options) => {
          const result = await base.run(path, args, options);
          if (!changed) {
            changed = true;
            writeFileSync(replacement, "#!/bin/sh\necho changed\n", {
              mode: 0o700,
            });
          }
          return result;
        }),
      },
      now,
    });

    await expect(
      racing.selectTool({ target: "ffmpeg", absolutePath: replacement }),
    ).rejects.toMatchObject({ code: "invalid_tool" });
    expect(repository.getTrustedActiveComponentReference("ffmpeg")?.id).toBe(
      priorId,
    );
  });

  it("keeps cache and output capacity evidence operation-specific", async () => {
    let output = "";
    let cache = "";
    const measuredOperationBytes = vi.fn(
      (target: "output_root" | "cache_root") =>
        target === "output_root"
          ? 3 * 1024 * 1024 * 1024
          : 1 * 1024 * 1024 * 1024,
    );
    const { root, service } = fixture({
      statfs: async (path) => ({
        bavail:
          path === output
            ? 4n * 1024n * 1024n
            : path === cache
              ? 32n * 1024n * 1024n
              : 0n,
        bsize: 1024n,
      }),
      measuredOperationBytes,
    });
    output = join(root, "output-volume");
    cache = join(root, "cache-volume");
    mkdirSync(output);
    mkdirSync(cache);
    await service.selectRoot({ target: "output_root", absolutePath: output });
    await service.selectRoot({ target: "cache_root", absolutePath: cache });

    const report = await service.getReadinessReport();
    expect(
      report.components.find(
        (component) => component.component === "output_storage",
      ),
    ).toMatchObject({ state: "blocked", reason: "storage_insufficient" });
    expect(
      report.components.find(
        (component) => component.component === "cache_storage",
      ),
    ).toMatchObject({ state: "ready", reason: "ready" });
    expect(
      report.operations.find(
        (operation) => operation.operation === "transcript_processing",
      )?.blockingComponents,
    ).not.toContain("output_storage");
    expect(
      report.operations.find(
        (operation) => operation.operation === "export_processing",
      )?.blockingComponents,
    ).toContain("output_storage");
    expect(measuredOperationBytes).toHaveBeenCalledWith("output_root");
    expect(measuredOperationBytes).toHaveBeenCalledWith("cache_root");
  });

  it("validates an exact writable root and keeps prior active state after an invalid replacement", async () => {
    const { root, service, repository } = fixture();
    const output = join(root, "output");
    const cache = join(root, "cache");
    writeFileSync(join(root, "placeholder"), "fixture");
    mkdirSync(output);
    mkdirSync(cache);

    await service.selectRoot({ target: "output_root", absolutePath: output });
    const previous =
      repository.getTrustedActiveComponentReference("output_root");
    const alias = join(root, "output-alias");
    symlinkSync(output, alias);
    await expect(
      service.selectRoot({ target: "output_root", absolutePath: alias }),
    ).rejects.toMatchObject({
      code: "invalid_path",
    });
    expect(
      repository.getTrustedActiveComponentReference("output_root")?.id,
    ).toBe(previous?.id);

    await service.selectRoot({ target: "cache_root", absolutePath: cache });
    expect(JSON.stringify(service.getSnapshot())).not.toContain(output);
    expect(JSON.stringify(service.getSnapshot())).not.toContain(cache);
    expect(service.getTrustedRuntimeConfig().outputRoot).toBe(output);
  });

  it("requires the fixed ffmpeg capability vocabulary and rejects malformed probe output", async () => {
    const { root, service, repository } = fixture({ runner: capableRunner() });
    const path = executable(root, "ffmpeg");
    await service.selectTool({ target: "ffmpeg", absolutePath: path });
    const previous = repository.getTrustedActiveComponentReference("ffmpeg");
    expect(previous?.contentSha256).toMatch(/^[a-f0-9]{64}$/u);
    const malformed = fixture({
      runner: {
        run: vi.fn(async () => ({ stdout: "ffmpeg version 8\n", stderr: "" })),
      },
    });
    const second = executable(malformed.root, "ffmpeg");
    await expect(
      malformed.service.selectTool({ target: "ffmpeg", absolutePath: second }),
    ).rejects.toBeInstanceOf(DesktopSetupValidationError);
    expect(repository.getTrustedActiveComponentReference("ffmpeg")?.id).toBe(
      previous?.id,
    );
  });

  it("rejects empty, incompatible, and failed tool probes before recording candidates", async () => {
    const empty = fixture({
      runner: { run: vi.fn(async () => ({ stdout: "", stderr: "" })) },
    });
    await expect(
      empty.service.selectTool({
        target: "whisper_cli",
        absolutePath: executable(empty.root, "whisper-cli"),
      }),
    ).rejects.toMatchObject({ code: "tool_probe_failed" });
    expect(
      empty.repository.getTrustedActiveComponentReference("whisper_cli"),
    ).toBeUndefined();

    const incompatible = fixture({
      runner: {
        run: vi.fn(async () => ({
          stdout: JSON.stringify({ version: "8.1" }),
          stderr: "",
        })),
      },
    });
    await expect(
      incompatible.service.selectTool({
        target: "ffprobe",
        absolutePath: executable(incompatible.root, "ffprobe"),
      }),
    ).rejects.toMatchObject({ code: "tool_probe_failed" });
    expect(
      incompatible.repository.getTrustedActiveComponentReference("ffprobe"),
    ).toBeUndefined();

    const failed = fixture({
      runner: {
        run: vi.fn(async () => Promise.reject(new Error("probe failed"))),
      },
    });
    await expect(
      failed.service.selectTool({
        target: "yt_dlp",
        absolutePath: executable(failed.root, "yt-dlp"),
      }),
    ).rejects.toMatchObject({ code: "tool_probe_failed" });
    expect(
      failed.repository.getTrustedActiveComponentReference("yt_dlp"),
    ).toBeUndefined();
  });

  it("checks an exact model pin with no public path leak and detects post-activation changes", async () => {
    const { root, service } = fixture();
    const model = join(root, "model.bin");
    const bytes = Buffer.from("pinned whisper fixture");
    writeFileSync(model, bytes, { mode: 0o600 });
    const pin = {
      displayName: "Fixture Whisper",
      expectedBytes: bytes.length,
      expectedSha256: createHash("sha256").update(bytes).digest("hex"),
      version: "fixture-v1",
    };
    await service.activateWhisperModel({ absolutePath: model, pin });
    expect(JSON.stringify(service.getSnapshot())).not.toContain(model);
    writeFileSync(model, Buffer.from("changed whisper fixture"));
    const report = await service.getReadinessReport();
    expect(
      report.components.find(
        (component) => component.component === "whisper_model",
      ),
    ).toMatchObject({
      state: "needs_action",
      reason: "model_changed",
    });
  });

  it("persists every closed setup action and keeps local readiness explicitly non-global", async () => {
    const { service, repository } = fixture();
    const actions = [
      { action: "set_rights_acknowledgement", acknowledged: true },
      { action: "set_privacy_acknowledgement", acknowledged: true },
      { action: "set_worker_enabled", enabled: true },
      { action: "set_translation_consent", consented: true },
      { action: "set_caption_provider", provider: "yt_dlp" },
      { action: "set_media_provider", provider: "yt_dlp_audio" },
      { action: "set_export_source_provider", provider: "yt_dlp" },
      { action: "set_speech_to_text_provider", provider: "whisper_cpp" },
      { action: "set_translation_provider", provider: "aws_translate" },
    ] as const;
    for (const action of actions) service.updateSetup(action);
    expect(repository.getSetup()).toMatchObject({
      rightsAcknowledged: true,
      privacyAcknowledged: true,
      workerEnabled: true,
      translationConsent: true,
      captionProvider: "yt_dlp",
      mediaProvider: "yt_dlp_audio",
      exportSourceProvider: "yt_dlp",
      speechToTextProvider: "whisper_cpp",
      translationProvider: "aws_translate",
    });
    const report = await service.getReadinessReport();
    expect(
      report.components.find(
        (component) => component.component === "export_worker",
      ),
    ).toMatchObject({
      state: "needs_action",
      reason: "worker_unavailable",
    });
    expect(
      report.operations.find(
        (operation) => operation.operation === "project_browsing",
      ),
    ).toMatchObject({
      state: "blocked",
      blockingComponents: expect.arrayContaining([
        "authentication",
        "cloud_api",
      ]),
    });
  });

  it("reports the in-agent export scheduler without inventing a separate service", async () => {
    let available = false;
    const { service } = fixture({
      exportWorkerStatus: () => ({ available }),
    });
    service.updateSetup({ action: "set_worker_enabled", enabled: true });
    expect(
      (await service.getReadinessReport()).components.find(
        (component) => component.component === "export_worker",
      ),
    ).toMatchObject({ state: "needs_action", reason: "worker_unavailable" });

    available = true;
    expect(
      (await service.getReadinessReport()).components.find(
        (component) => component.component === "export_worker",
      ),
    ).toMatchObject({ state: "ready", reason: "ready" });

    available = false;
    const cloudFailure = fixture({
      exportWorkerStatus: () => ({
        available: false,
        issue: "cloud_unavailable",
      }),
    }).service;
    cloudFailure.updateSetup({ action: "set_worker_enabled", enabled: true });
    expect(
      (await cloudFailure.getReadinessReport()).components.find(
        (component) => component.component === "export_worker",
      ),
    ).toMatchObject({
      state: "blocked",
      reason: "cloud_unavailable",
      remediation: "retry",
    });
  });
});

describe("this-computer status", () => {
  it("reports independent capacity, uses the captured cache and projects only needs_action", async () => {
    let available = 0n;
    let unavailable = false;
    const statfs = vi.fn(async () => {
      if (unavailable) throw new Error("/private/must-not-leak");
      return { bavail: available, bsize: 1n };
    });
    const { root, service, workingFiles } = fixture({ statfs });
    const output = join(root, "exports");
    const cache = join(root, "newly-selected-cache");
    mkdirSync(output);
    mkdirSync(cache);
    writeFileSync(join(workingFiles, "transcript"), "abc");
    writeFileSync(join(cache, "unrelated"), "ignore this");
    const emptyFolders = await service.getThisComputerStatus();
    expect(emptyFolders.folders).toEqual([
      { target: "cache_root", state: "not_set", freeBytes: null },
      { target: "output_root", state: "not_set", freeBytes: null },
    ]);
    expect(emptyFolders.workingFiles).toEqual({
      bytes: 3,
      bytesIsLowerBound: false,
      willBeRemade: ["offline_transcript_copies"],
    });
    expect(emptyFolders.skippedSteps).toEqual(
      expect.arrayContaining([
        "cache_root",
        "cache_storage",
        "output_root",
        "output_storage",
      ]),
    );
    expect(emptyFolders.hasSkippedSteps).toBe(true);
    expect(statfs).not.toHaveBeenCalled();

    await service.selectRoot({
      target: "output_root",
      absolutePath: output,
      displayName: output,
    });
    await service.selectRoot({ target: "cache_root", absolutePath: cache });
    const cacheMtime = statSync(cache).mtimeMs;
    const outputMtime = statSync(output).mtimeMs;
    for (const capacity of [0n, 5n * 1024n ** 3n, 12n * 1024n ** 3n]) {
      available = capacity;
      statfs.mockClear();
      const status = await service.getThisComputerStatus();
      const state = capacity < 10n * 1024n ** 3n ? "low" : "ready";
      expect(status.folders).toEqual([
        {
          target: "cache_root",
          displayName: "newly-selected-cache",
          state,
          freeBytes: Number(capacity),
        },
        { target: "output_root", state, freeBytes: Number(capacity) },
      ]);
      expect(statfs).toHaveBeenCalledTimes(2);
      expect(status.skippedSteps).not.toContain("cache_storage");
      expect(status.skippedSteps).not.toContain("output_storage");
      expect(status.skippedSteps).not.toContain("cache_root");
      expect(status.skippedSteps).not.toContain("output_root");
      expect(status.workingFiles.bytes).toBe(3);
      expect(JSON.stringify(status)).not.toContain(root);
    }
    expect(statSync(cache).mtimeMs).toBe(cacheMtime);
    expect(statSync(output).mtimeMs).toBe(outputMtime);
    unavailable = true;
    const status = await service.getThisComputerStatus();
    expect(
      status.folders.map(({ state, freeBytes }) => ({ state, freeBytes })),
    ).toEqual([
      { state: "unavailable", freeBytes: null },
      { state: "unavailable", freeBytes: null },
    ]);
    expect(status.skippedSteps).toEqual(
      expect.arrayContaining(["cache_storage", "output_storage"]),
    );
    expect(JSON.stringify(status)).not.toContain("/private/");
    expect(readFileSync(join(workingFiles, "transcript"), "utf8")).toBe("abc");
  });

  it("projects exactly the readiness needs_action components, not blocked or degraded ones", async () => {
    const { root, service } = fixture({
      statfs: async () => ({ bavail: 5n * 1024n ** 3n, bsize: 1n }),
    });
    await service.selectRoot({ target: "cache_root", absolutePath: root });
    const status = await service.getThisComputerStatus();
    const report = await service.getReadinessReport();
    expect(status.skippedSteps).toEqual(
      report.components
        .filter((c) => c.state === "needs_action")
        .map((c) => c.component),
    );
    expect(
      report.components.find((c) => c.component === "cache_storage")?.state,
    ).toBe("degraded");
    expect(status.skippedSteps).not.toContain("cache_storage");
  });
});

describe("bounded working-files measurement", () => {
  it("counts nested regular files only; symlinks are entries but never followed", () => {
    const { root, workingFiles, workingFilesRoot } = fixture();
    const nested = join(workingFiles, "nested");
    mkdirSync(nested);
    writeFileSync(join(workingFiles, "a"), "abc");
    writeFileSync(join(nested, "b"), "12345");
    writeFileSync(join(root, "outside"), "outside bytes");
    symlinkSync(join(root, "outside"), join(workingFiles, "file-link"));
    symlinkSync(root, join(nested, "directory-link"));
    symlinkSync(join(root, "missing"), join(workingFiles, "dangling"));
    expect(measureWorkingFiles(workingFilesRoot, 6)).toEqual({
      bytes: 8,
      bytesIsLowerBound: false,
    });
    expect(measureWorkingFiles(workingFilesRoot, 5).bytesIsLowerBound).toBe(
      true,
    );
    expect(measureWorkingFiles(workingFilesRoot, 0)).toEqual({
      bytes: 0,
      bytesIsLowerBound: true,
    });
    expect(readFileSync(join(root, "outside"), "utf8")).toBe("outside bytes");
  });

  it("distinguishes empty or absent roots from replacement and symlink roots", async () => {
    const { root, workingFiles, workingFilesRoot, service } = fixture();
    expect(measureWorkingFiles(workingFilesRoot, 0)).toEqual({
      bytes: 0,
      bytesIsLowerBound: false,
    });
    renameSync(workingFiles, join(root, "old-cache"));
    expect(measureWorkingFiles(workingFilesRoot)).toEqual({
      bytes: 0,
      bytesIsLowerBound: false,
    });
    mkdirSync(workingFiles);
    expect(() => measureWorkingFiles(workingFilesRoot)).toThrow(
      WorkingFilesUnavailableError,
    );
    await expect(service.getThisComputerStatus()).rejects.toThrow(
      "Working-files storage is unavailable.",
    );
    rmdirSync(workingFiles);
    symlinkSync(join(root, "old-cache"), workingFiles);
    expect(() => measureWorkingFiles(workingFilesRoot)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(() => captureWorkingFilesRoot(workingFiles)).toThrow(
      WorkingFilesUnavailableError,
    );
  });

  it("bounds open directory depth and rejects redirected ancestors", () => {
    const { root, workingFiles, workingFilesRoot } = fixture();
    let deep = workingFiles;
    for (let i = 0; i < 70; i++) {
      deep = join(deep, "d");
      mkdirSync(deep);
    }
    writeFileSync(join(deep, "deep"), "not measured");
    expect(measureWorkingFiles(workingFilesRoot)).toEqual({
      bytes: 0,
      bytesIsLowerBound: true,
    });
    const parent = join(root, "parent");
    mkdirSync(parent);
    mkdirSync(join(parent, "cache"));
    const captured = captureWorkingFilesRoot(join(parent, "cache"));
    renameSync(parent, join(root, "moved"));
    symlinkSync(join(root, "moved"), parent);
    expect(() => measureWorkingFiles(captured)).toThrow(
      WorkingFilesUnavailableError,
    );
  });
});

describe("confirmed working-files maintenance", () => {
  it("round-trips the real local route, temporary filesystem and SQLite grants", async () => {
    const { root, workingFiles, service, database } = fixture({
      useRealStatfs: true,
    });
    const runtime = new LocalRuntimeCoordinator(() => ({
      pendingAcceptance: 0,
      accepted: 0,
      executing: 0,
      complete: 0,
      failed: 0,
      canceled: 0,
      needsAttention: 0,
      recoveryRequired: 0,
      activeSourceLifecycleCount: 0,
    }));
    const secret = "s".repeat(64);
    const nativeSecret = "n".repeat(64);
    const app = createLocalAgent({
      desktopSession: { secret, origin: "rvc://app" },
      desktopNativeActionSecret: nativeSecret,
      desktopSetup: service,
      runtime,
    });
    const session = { origin: "rvc://app", "x-research-video-session": secret };
    const native = {
      ...session,
      "x-research-video-native-action": nativeSecret,
    };
    const get = () =>
      app.inject({
        method: "GET",
        url: "/api/desktop-setup/this-computer",
        headers: session,
      });
    const clear = (headers = native, payload = { confirm: true }) =>
      app.inject({
        method: "POST",
        url: "/api/desktop-setup/working-files/clear",
        headers,
        payload,
      });
    try {
      const output = join(root, "output");
      const models = join(root, "models");
      const nested = join(workingFiles, "nested");
      for (const directory of [output, models, nested]) mkdirSync(directory);
      writeFileSync(join(output, "keep"), "export");
      writeFileSync(join(models, "keep"), "model");
      writeFileSync(join(nested, "copy"), "abc");
      symlinkSync(output, join(nested, "outside"));
      await service.selectRoot({ target: "cache_root", absolutePath: root });
      await service.selectRoot({ target: "output_root", absolutePath: output });
      database
        .prepare(
          `INSERT INTO verified_transcript_cache
           (project_id, video_id, transcript_version_id, manifest_sha256, cache_path, sync_state, server_version, verified_at)
           VALUES ('project', 'video', 'version', ?, ?, 'verified', 1, ?)`,
        )
        .run("a".repeat(64), nested, now().toISOString());
      const grant = {
        projectId: "project",
        catalogVideoId: "video",
        transcriptVersionId: "version",
        authorizationScopeSha256: "b".repeat(64),
      };
      const grants = new LocalTranscriptCacheAuthorizationRepository(
        database,
        now,
      );
      grants.authorize(grant);
      const initial = await get();
      expect(initial.statusCode).toBe(200);
      expect(initial.json().workingFiles).toEqual({
        bytes: 3,
        bytesIsLowerBound: false,
        willBeRemade: ["offline_transcript_copies"],
      });
      for (const folder of initial.json().folders) {
        expect(Number.isSafeInteger(folder.freeBytes)).toBe(true);
        expect(folder.freeBytes).toBeGreaterThanOrEqual(0);
      }
      expect(initial.body).not.toContain(root);
      expect(
        (await clear({ ...native, "x-research-video-native-action": "wrong" }))
          .statusCode,
      ).toBe(401);
      expect((await clear(native, { confirm: false })).statusCode).toBe(400);
      const operation = runtime.beginOperation("transcript");
      try {
        expect((await clear()).statusCode).toBe(409);
        expect(grants.hasAuthorization(grant)).toBe(true);
        expect(readFileSync(join(nested, "copy"), "utf8")).toBe("abc");
      } finally {
        operation.finish();
      }
      const inode = statSync(workingFiles).ino;
      const cleared = await clear();
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().status.workingFiles.bytes).toBe(0);
      expect(grants.hasAuthorization(grant)).toBe(false);
      expect(readdirSync(workingFiles)).toEqual([]);
      expect(statSync(workingFiles).ino).toBe(inode);
      expect(readFileSync(join(output, "keep"), "utf8")).toBe("export");
      expect(readFileSync(join(models, "keep"), "utf8")).toBe("model");
      renameSync(workingFiles, join(root, "old-cache"));
      symlinkSync(output, workingFiles);
      expect((await clear()).statusCode).toBe(503);
      expect(readFileSync(join(output, "keep"), "utf8")).toBe("export");
    } finally {
      await app.close();
      database.close();
    }
  });

  it("clears only the captured cache children and returns fresh path-free status", async () => {
    const { root, workingFiles, service, database } = fixture();
    const nested = join(workingFiles, "nested");
    mkdirSync(nested);
    writeFileSync(join(nested, "copy"), "abc");
    writeFileSync(join(root, "outside"), "keep");
    symlinkSync(root, join(nested, "outside-dir"));
    symlinkSync(join(root, "outside"), join(workingFiles, "outside-file"));
    const newlySelected = join(root, "new-cache");
    mkdirSync(newlySelected);
    writeFileSync(join(newlySelected, "keep"), "safe");
    await service.selectRoot({
      target: "cache_root",
      absolutePath: newlySelected,
    });
    const inode = statSync(workingFiles).ino;
    database
      .prepare(
        `INSERT INTO verified_transcript_cache
      (project_id, video_id, transcript_version_id, manifest_sha256, cache_path, sync_state, server_version, verified_at)
      VALUES ('project', 'video', 'version', ?, ?, 'verified', 1, ?)`,
      )
      .run("a".repeat(64), nested, now().toISOString());
    const grant = {
      projectId: "project",
      catalogVideoId: "video",
      transcriptVersionId: "version",
      authorizationScopeSha256: "b".repeat(64),
    };
    const grants = new LocalTranscriptCacheAuthorizationRepository(
      database,
      now,
    );
    grants.authorize(grant);
    expect(grants.hasAuthorization(grant)).toBe(true);
    const response = await service.clearWorkingFiles();
    expect(grants.hasAuthorization(grant)).toBe(false);
    expect(
      database
        .prepare("SELECT count(*) AS count FROM verified_transcript_cache")
        .get(),
    ).toEqual({ count: 0 });
    expect(response.clearedAt).toBe(now().toISOString());
    expect(response.status.workingFiles).toEqual({
      bytes: 0,
      bytesIsLowerBound: false,
      willBeRemade: ["offline_transcript_copies"],
    });
    expect(JSON.stringify(response)).not.toContain(root);
    expect(readdirSync(workingFiles)).toEqual([]);
    expect(statSync(workingFiles).ino).toBe(inode);
    expect(readFileSync(join(root, "outside"), "utf8")).toBe("keep");
    expect(readFileSync(join(newlySelected, "keep"), "utf8")).toBe("safe");
    await expect(service.clearWorkingFiles()).resolves.toMatchObject({
      status: { workingFiles: { bytes: 0 } },
    });
    database.close();
  });

  it("rejects replaced roots before invalidation and never follows symlinks", () => {
    const { root, workingFiles, workingFilesRoot, database } = fixture();
    const invalidate = vi.fn();
    const old = join(root, "old-cache");
    renameSync(workingFiles, old);
    writeFileSync(join(old, "keep"), "safe");
    mkdirSync(workingFiles);
    writeFileSync(join(workingFiles, "replacement"), "safe");
    expect(() => clearWorkingFiles(workingFilesRoot, invalidate)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(invalidate).not.toHaveBeenCalled();
    expect(readFileSync(join(workingFiles, "replacement"), "utf8")).toBe(
      "safe",
    );
    rmSync(workingFiles, { recursive: true });
    symlinkSync(old, workingFiles);
    expect(() => clearWorkingFiles(workingFilesRoot, invalidate)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(invalidate).not.toHaveBeenCalled();
    expect(readFileSync(join(old, "keep"), "utf8")).toBe("safe");
    database.close();
  });

  it("does not touch bytes if database invalidation fails; reports incomplete traversal as failure", () => {
    const { workingFiles, workingFilesRoot, database } = fixture();
    const file = join(workingFiles, "copy");
    writeFileSync(file, "abc");
    expect(() =>
      clearWorkingFiles(workingFilesRoot, () => {
        throw new Error("private detail");
      }),
    ).toThrow(WorkingFilesUnavailableError);
    expect(readFileSync(file, "utf8")).toBe("abc");
    let deep = workingFiles;
    for (let i = 0; i < 65; i++) {
      deep = join(deep, "d");
      mkdirSync(deep);
    }
    const invalidate = vi.fn();
    expect(() => clearWorkingFiles(workingFilesRoot, invalidate)).toThrow(
      WorkingFilesUnavailableError,
    );
    expect(invalidate).toHaveBeenCalledOnce();
    // Removing the synthetic obstacle permits retry without restoring authority.
    rmSync(join(workingFiles, "d"), { recursive: true });
    clearWorkingFiles(workingFilesRoot, invalidate);
    expect(readdirSync(workingFiles)).toEqual([]);
    database.close();
  });
});
