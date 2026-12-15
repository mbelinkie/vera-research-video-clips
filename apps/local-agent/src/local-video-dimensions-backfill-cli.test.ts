import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalFileLocations,
  runLocalMigrations,
} from "@research-video/db-local";
import { LibrarySourceSchema } from "@research-video/contracts";
import * as media from "@research-video/media/local-file-video";
import { pickedLocation } from "./local-file-original.ts";
import {
  parseBackfillArguments,
  runBackfillCli,
} from "./local-video-dimensions-backfill-cli.ts";

const projectId = randomUUID();
const userId = randomUUID();
const secret = "Bearer fixture-private-secret";
const env = { RESEARCH_AUTHORIZATION: secret };
const args = (
  db = "/private/fixture.sqlite",
  origin = "https://fixture.invalid",
) => [
  "--project-id",
  projectId,
  "--locator-db",
  db,
  "--cloud-origin",
  origin,
  "--ffmpeg",
  "/fixture/ffmpeg",
  "--ffprobe",
  "/fixture/ffprobe",
];
const output = () => ({ stdout: vi.fn(), stderr: vi.fn() });

afterEach(() => vi.restoreAllMocks());

describe("explicit backfill CLI", () => {
  it("requires all flags and bearer, rejects ambiguous or unsafe input", async () => {
    expect(parseBackfillArguments(args(), env)).toMatchObject({
      projectId,
      apply: false,
    });
    expect(parseBackfillArguments([...args(), "--apply"], env).apply).toBe(
      true,
    );
    expect(
      parseBackfillArguments(
        args("/fixture.sqlite", "http://127.0.0.1:9999"),
        env,
      ).cloudOrigin,
    ).toBe("http://127.0.0.1:9999");
    const invalid = [
      [],
      args().slice(0, -2),
      args("relative.sqlite"),
      args("/fixture.sqlite", "http://remote.invalid"),
      args("/fixture.sqlite", "https://user:password@fixture.invalid"),
      args("/fixture.sqlite", "https://fixture.invalid/private"),
      [...args(), "--apply=false"],
      [...args(), "--project-id", randomUUID()],
      [...args(), "--token", secret],
      [...args(), "--apply", "--apply"],
      ["--project-id", "bad", ...args().slice(2)],
    ];
    for (const argv of invalid) {
      const logs = output();
      const openDatabase = vi.fn();
      expect(await runBackfillCli(argv, { ...logs, env, openDatabase })).toBe(
        2,
      );
      expect(openDatabase).not.toHaveBeenCalled();
      expect(JSON.stringify(logs.stderr.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(logs.stderr.mock.calls)).not.toContain("/private/");
    }
    for (const authorization of [
      undefined,
      "Basic x",
      "Bearer a\nb",
      "Bearer ",
    ]) {
      expect(
        await runBackfillCli(args(), {
          ...output(),
          env: { RESEARCH_AUTHORIZATION: authorization },
        }),
      ).toBe(2);
    }
  });

  it("uses the real read-only SQLite adapter, verified fixture original and scoped cloud runner", async () => {
    const root = await mkdtemp(join(tmpdir(), "dimensions-cli-"));
    try {
      const dbPath = join(root, "locator.sqlite");
      const original = join(root, "fixture.mp4");
      const bytes = Buffer.from("synthetic fixture bytes");
      await writeFile(original, bytes);
      const id = "00000000-0000-4000-8000-000000000001";
      const missing = "00000000-0000-4000-8000-000000000002";
      const db = new DatabaseSync(dbPath);
      try {
        runLocalMigrations(db);
        const locations = new LocalFileLocations(db);
        expect(
          locations.save(
            { userId, projectId, sourceId: id },
            await pickedLocation(original),
          ),
        ).toBe(true);
      } finally {
        db.close();
      }
      const before = await readFile(dbPath);
      const identity = {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteSize: bytes.length,
        format: "mp4",
      };
      let row = LibrarySourceSchema.parse({
        id,
        projectId,
        kind: "local_video",
        version: 3,
        hidden: true,
        addedAt: null,
        bibliography: { title: { value: "private-title", state: "confirmed" } },
        details: {
          localFile: identity,
          width: 720,
          height: 480,
          durationMs: 1000,
        },
      });
      const absent = { ...row, id: missing };
      const probe = vi.spyOn(media, "probeReferenceVideo").mockResolvedValue({
        width: 853,
        height: 480,
        durationMs: 1000,
        container: "mov,mp4",
        streams: [],
      });
      let writes = 0;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe("https://fixture.invalid");
        expect(new Headers(init?.headers).get("authorization")).toBe(secret);
        if (url.pathname === "/api/session/profile")
          return Response.json({ id: userId });
        expect(url.pathname.startsWith("/api/projects/" + projectId)).toBe(
          true,
        );
        if (init?.method === "HEAD") return new Response(null, { status: 204 });
        if (init?.method === "POST") {
          writes++;
          expect(url.pathname.endsWith(id + "/display-dimensions")).toBe(true);
          expect(JSON.parse(String(init.body))).toEqual({
            identity,
            expectedVersion: 3,
            width: 853,
            height: 480,
          });
          row = LibrarySourceSchema.parse({
            ...row,
            version: 4,
            details: { ...row.details, width: 853 },
          });
          return Response.json(row);
        }
        return Response.json([row, absent]);
      };
      const checkExecutable = vi.fn(async () => {});
      for (const [flags, expected] of [
        [[], "would_update"],
        [["--apply"], "updated"],
        [["--apply"], "unchanged"],
      ] as const) {
        const logs = output();
        expect(
          await runBackfillCli([...args(dbPath), ...flags], {
            ...logs,
            env,
            fetch,
            checkExecutable,
          }),
        ).toBe(1);
        const report = JSON.parse(logs.stdout.mock.calls[0]![0]);
        expect(report.mode).toBe(flags.length ? "apply" : "dry-run");
        expect(report.counts[expected]).toBe(1);
        expect(report.counts.relink_required).toBe(1);
        expect(report.outcomes).toEqual([
          { sourceId: id, status: expected },
          { sourceId: missing, status: "relink_required" },
        ]);
        expect(logs.stdout.mock.calls[0]![0]).not.toMatch(
          /fixture-private-secret|private-title|fixture\.mp4|locator\.sqlite/,
        );
        expect(logs.stderr).not.toHaveBeenCalled();
        expect(writes).toBe(flags.length ? 1 : 0);
      }
      expect(probe).toHaveBeenCalledTimes(3);
      expect(await readFile(dbPath)).toEqual(before);
      expect(await readFile(original)).toEqual(bytes);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("closes on fatal failure and redacts raw errors; missing DB is not created", async () => {
    const root = await mkdtemp(join(tmpdir(), "dimensions-cli-cleanup-"));
    try {
      const dbPath = join(root, "missing.sqlite");
      const logs = output();
      const checkExecutable = vi.fn(async () => {});
      expect(
        await runBackfillCli(args(dbPath), { ...logs, env, checkExecutable }),
      ).toBe(1);
      await expect(readFile(dbPath)).rejects.toMatchObject({ code: "ENOENT" });
      const close = vi.fn();
      const openDatabase = vi.fn(
        () =>
          ({
            prepare: () => ({ all: () => [] }),
            close,
          }) as unknown as DatabaseSync,
      );
      const fetch = vi.fn(async () => {
        throw new Error(secret + " " + dbPath);
      });
      expect(
        await runBackfillCli(args(dbPath), {
          ...logs,
          env,
          checkExecutable,
          openDatabase,
          fetch,
        }),
      ).toBe(1);
      expect(close).toHaveBeenCalledOnce();
      expect(JSON.stringify(logs.stderr.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(logs.stderr.mock.calls)).not.toContain(dbPath);
      expect(logs.stdout).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports an empty successful scan and closes its database", async () => {
    const logs = output();
    const close = vi.fn();
    const openDatabase = () =>
      ({
        prepare: () => ({ all: () => [] }),
        close,
      }) as unknown as DatabaseSync;
    const fetch: typeof globalThis.fetch = async (input, init) =>
      String(input).endsWith("/profile")
        ? Response.json({ id: userId })
        : init?.method === "HEAD"
          ? new Response(null, { status: 204 })
          : Response.json([]);
    expect(
      await runBackfillCli(args(), {
        ...logs,
        env,
        openDatabase,
        fetch,
        checkExecutable: async () => {},
      }),
    ).toBe(0);
    expect(close).toHaveBeenCalledOnce();
    expect(JSON.parse(logs.stdout.mock.calls[0]![0])).toMatchObject({
      mode: "dry-run",
      outcomes: [],
    });
  });
});
