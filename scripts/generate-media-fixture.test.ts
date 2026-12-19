import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("./generate-media-fixture.ts", import.meta.url),
);
const tsx = import.meta.resolve("tsx");
const roots: string[] = [];
const names = ["synthetic-4s.mp4", "synthetic-32s.mp4"] as const;

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vera-fixture-retry-")));
  roots.push(root);
  const bin = join(root, "bin");
  const media = join(root, "tests/fixtures/media");
  const log = join(root, "argv.jsonl");
  mkdirSync(bin);
  mkdirSync(media, { recursive: true });
  const fake = join(bin, "ffmpeg");
  writeFileSync(
    fake,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      "const output = args.at(-1);",
      'const input = args.find(a => a.startsWith("color=c="));',
      'const fixture = input.endsWith(":d=4") ? "4" : "32";',
      'fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(args) + "\\n");',
      "if (process.env.STUB_MISSING === fixture) process.exit(0);",
      "if (process.env.STUB_FAIL === fixture) {",
      '  fs.writeFileSync(output, "partial-" + fixture);',
      "  process.exit(7);",
      "}",
      'fs.writeFileSync(output, "encoded-" + fixture);',
      "",
    ].join("\n"),
  );
  chmodSync(fake, 0o755);
  const path4 = join(media, names[0]);
  const path32 = join(media, names[1]);
  writeFileSync(path4, "old-4");
  writeFileSync(path32, "old-32");
  return {
    media,
    path4,
    path32,
    run(fail = "", missing = "") {
      writeFileSync(log, "");
      const result = spawnSync(process.execPath, ["--import", tsx, script], {
        cwd: root,
        env: {
          ...process.env,
          PATH: [bin, dirname(process.execPath)].join(delimiter),
          STUB_LOG: log,
          STUB_FAIL: fail,
          STUB_MISSING: missing,
        },
        encoding: "utf8",
        timeout: 10_000,
      });
      if (result.error) throw result.error;
      return result;
    },
    args(): string[][] {
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    },
  };
}

function expectedArgs(color: string, frequency: string, duration: string) {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=640x360:r=30:d=${duration}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    "-y",
  ];
}

it("preserves the old first fixture after a partial encoder failure", () => {
  const f = setup();
  const result = f.run("4");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("FFmpeg exited with status 7");
  expect(f.args()).toHaveLength(1);
  expect(readFileSync(f.path4, "utf8")).toBe("old-4");
  expect(readFileSync(f.path32, "utf8")).toBe("old-32");
  expect(result.stdout).toBe("");
  expect(readdirSync(f.media).sort()).toEqual([...names].sort());
});

it("publishes both successful encodes under the unchanged final names and media arguments", () => {
  const f = setup();
  const result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(`${f.path4}\n${f.path32}\n`);
  expect(readFileSync(f.path4, "utf8")).toBe("encoded-4");
  expect(readFileSync(f.path32, "utf8")).toBe("encoded-32");
  const args = f.args();
  expect(args).toHaveLength(2);
  const [first, second] = args;
  expect(first!.slice(0, -1)).toEqual(expectedArgs("0x1b2430", "440", "4"));
  expect(second!.slice(0, -1)).toEqual(
    expectedArgs("0x2b183f", "523.25", "32"),
  );
  for (const argv of [first!, second!]) {
    const temporary = argv.at(-1)!;
    expect(isAbsolute(temporary)).toBe(true);
    expect(dirname(temporary)).toBe(f.media);
    expect(extname(temporary)).toBe(".mp4");
    expect(temporary).not.toBe(f.path4);
    expect(temporary).not.toBe(f.path32);
    expect(existsSync(temporary)).toBe(false);
  }
  expect(first!.at(-1)).not.toBe(second!.at(-1));
  expect(readdirSync(f.media).sort()).toEqual([...names].sort());
});

it("keeps the successful first fixture and old second fixture on second failure, then retries", () => {
  const f = setup();
  const failure = f.run("32");
  expect(failure.status).not.toBe(0);
  expect(failure.stderr).toContain("FFmpeg exited with status 7");
  expect(failure.stdout).toBe(`${f.path4}\n`);
  expect(f.args()).toHaveLength(2);
  expect(readFileSync(f.path4, "utf8")).toBe("encoded-4");
  expect(readFileSync(f.path32, "utf8")).toBe("old-32");
  expect(readdirSync(f.media).sort()).toEqual([...names].sort());
  const previousAttempts = f.args().map((argv) => argv.at(-1));
  const retry = f.run();
  expect(retry.status, retry.stderr).toBe(0);
  expect(retry.stdout).toBe(`${f.path4}\n${f.path32}\n`);
  expect(f.args()).toHaveLength(2);
  for (const argv of f.args())
    expect(previousAttempts).not.toContain(argv.at(-1));
  expect(readFileSync(f.path4, "utf8")).toBe("encoded-4");
  expect(readFileSync(f.path32, "utf8")).toBe("encoded-32");
  expect(readdirSync(f.media).sort()).toEqual([...names].sort());
});

it("does not create a final fixture when no previous output exists and encoding fails", () => {
  const f = setup();
  rmSync(f.path4);
  const result = f.run("4");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("FFmpeg exited with status 7");
  expect(f.args()).toHaveLength(1);
  expect(existsSync(f.path4)).toBe(false);
  expect(readFileSync(f.path32, "utf8")).toBe("old-32");
  expect(result.stdout).toBe("");
  expect(readdirSync(f.media)).toEqual([names[1]]);
});

it("does not report success if the encoder exits zero without producing an output", () => {
  const f = setup();
  const result = f.run("", "4");
  expect(result.status).not.toBe(0);
  expect(f.args()).toHaveLength(1);
  expect(readFileSync(f.path4, "utf8")).toBe("old-4");
  expect(readFileSync(f.path32, "utf8")).toBe("old-32");
  expect(result.stdout).toBe("");
  expect(readdirSync(f.media).sort()).toEqual([...names].sort());
});
