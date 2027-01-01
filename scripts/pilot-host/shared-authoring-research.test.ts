// script-to-timeline #2055: what the host tells Authoring about Research's private
// listener. Nothing, unless AUTHORING_RESEARCH_PORT turns the listener on.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../packages/config/src/index.ts";
import { authoringResearchSettings } from "./shared-authoring-research.ts";
import type { SharedSettings } from "./shared-config.ts";
import { authoringCommand } from "./shared-start.ts";
import type { SharedRecord } from "./shared-state.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "vera-research-way-"));
  await mkdir(join(root, "media"));
  await writeFile(join(root, "python"), "#!/bin/sh\n", { mode: 0o700 });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const places = () => ({
  SHARED_RESEARCH_PYTHON: join(root, "python"),
  SHARED_RESEARCH_MEDIA_ROOT: join(root, "media"),
});
const pilot = () => ({
  AUTHORING_RESEARCH_PORT: "43320",
  DATA_DIR: join(root, "data"),
});
const taken: [string, number][] = [["SHARED_AUTHORING_PORT", 43_215]];
const read = async (
  env: Record<string, string | undefined>,
  pilotEnv: Record<string, string | undefined>,
) => {
  const problems: string[] = [];
  const settings = await authoringResearchSettings(
    env,
    pilotEnv,
    taken,
    problems,
  );
  return { settings, problems };
};

describe("Authoring's way into Research", () => {
  it("is off without the listener's port, whatever else is set", async () => {
    expect(await read({}, {})).toEqual({ settings: undefined, problems: [] });
    expect(await read(places(), { DATA_DIR: root })).toEqual({
      settings: undefined,
      problems: [],
    });
  });

  it("names every piece that is missing or unusable once the port is set", async () => {
    const none = await read({}, pilot());
    expect(none.settings).toBeUndefined();
    expect(none.problems).toEqual([
      "SHARED_RESEARCH_PYTHON is missing in shared.env; AUTHORING_RESEARCH_PORT needs it",
      "SHARED_RESEARCH_MEDIA_ROOT is missing in shared.env; AUTHORING_RESEARCH_PORT needs it",
    ]);
    const wrong = await read(
      {
        SHARED_RESEARCH_PYTHON: join(root, "media"),
        SHARED_RESEARCH_MEDIA_ROOT: "media",
        SHARED_RESEARCH_PREPARED_ROOT: join(root, "absent"),
      },
      pilot(),
    );
    expect(wrong.settings).toBeUndefined();
    expect(wrong.problems).toEqual([
      "SHARED_RESEARCH_PYTHON is not a program this user can run",
      "SHARED_RESEARCH_MEDIA_ROOT must be a plain absolute path",
      "SHARED_RESEARCH_PREPARED_ROOT is not a folder",
    ]);
    for (const port of ["80", "43215", "x"])
      expect(
        (await read(places(), { ...pilot(), AUTHORING_RESEARCH_PORT: port }))
          .problems,
        port,
      ).toEqual([expect.stringContaining("AUTHORING_RESEARCH_PORT must")]);
  });

  it("looks for finished cuts exactly where Research puts them", async () => {
    for (const extra of [{}, { CLIP_EXPORT_DIR: join(root, "cuts") }]) {
      const env = { ...pilot(), ...extra };
      const { settings, problems } = await read(places(), env);
      expect(problems).toEqual([]);
      const { DATA_DIR, ...rest } = env as Record<string, string>;
      expect(settings?.exportRoot).toBe(
        loadConfig({
          DATA_DIR,
          ...("CLIP_EXPORT_DIR" in rest && {
            CLIP_EXPORT_DIR: rest.CLIP_EXPORT_DIR,
          }),
        }).clipExportDir,
      );
    }
  });

  it("reaches Authoring's start command only when it is on, and never as a credential", async () => {
    const authoring = join(root, "authoring");
    const script = join(
      authoring,
      "packages/project-service-host/src/serve-shared.ts",
    );
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, "");
    await mkdir(join(root, "prepared"));
    const settings = {
      secretsDir: join(root, "secrets"),
      authoringPort: 43_215,
      pgPort: 5_432,
      countdownRoot: join(root, "countdowns"),
      gateRoot: join(root, "gate"),
    } as SharedSettings;
    const record = {
      roots: { research: join(root, "research"), authoring },
      releases: { research: "1".repeat(40), authoring: "2".repeat(40) },
      identity: { deployment: randomUUID() },
    } as unknown as SharedRecord;
    const off = (await authoringCommand(settings, record, 1)).env;
    expect(Object.keys(off).filter((name) => /RESEARCH/u.test(name))).toEqual(
      [],
    );
    const { settings: authoringResearch } = await read(
      { ...places(), SHARED_RESEARCH_PREPARED_ROOT: join(root, "prepared") },
      pilot(),
    );
    const on = (
      await authoringCommand(
        { ...settings, authoringResearch: authoringResearch! },
        record,
        1,
      )
    ).env;
    expect(on).toEqual({
      ...off,
      VERA_STT_SHARED_RESEARCH_ORIGIN: "http://127.0.0.1:43320",
      VERA_STT_SHARED_RESEARCH_MEDIA_ROOT: join(root, "media"),
      VERA_STT_SHARED_RESEARCH_PYTHON: join(root, "python"),
      VERA_STT_SHARED_RESEARCH_EXPORT_ROOT: join(root, "data", "exports"),
      VERA_STT_SHARED_RESEARCH_PREPARED_ROOT: join(root, "prepared"),
    });
    expect(Object.keys(on).filter((name) => /BEARER/u.test(name))).toEqual([]);
  });
});
