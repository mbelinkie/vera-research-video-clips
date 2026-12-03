// Opt-in mutation campaign for #214. Run only in the managed disposable
// Linux checkout, never in a retained worktree. Each mutant is restored
// byte-for-byte before the next test, even if the test runner fails.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(".");
if (process.platform !== "linux" || !root.startsWith("/tmp/"))
  throw new Error("Require a disposable Linux-local checkout");

function requireClean() {
  const result = spawnSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
  });
  if (result.status !== 0 || result.stdout.trim())
    throw new Error("Require an exact clean checkout");
}

const agent = "apps/local-agent/src/local-files";
const original = "apps/local-agent/src/local-file-original";
const media = "packages/providers/src/library-audio-media";
const speech = "packages/providers/src/library-audio-speech";
const large = "registers a WAV over the upload limit";
const tiny = "keeps an already normalized";
const video = "refuses a real video";
const duration = "refuses over-duration reference audio";
const provenance = "binds descriptor speech to the original hash";
const sameSize = "refuses a same-size rewrite even when its mtime is restored";

const cases = [
  {
    name: "old original byte cap",
    file: agent,
    edits: [
      [
        "const original = await resolveOriginal(location, identity, signal);\n    try {\n      const result = await work(original.file);",
        "if (identity.byteSize > 50 * 1024 * 1024) throw fileError(413, 'old size limit');\n    const original = await resolveOriginal(location, identity, signal);\n    try {\n      const result = await work(original.file);",
      ],
    ],
    tests: [agent],
    filter: large,
    failure: /expected 413 to be 200/i,
  },
  {
    name: "original identity SHA",
    file: original,
    edits: [
      [
        "!sameLocalFile(await hashOriginal(original, signal), expected)",
        "false",
      ],
    ],
    tests: [original],
    filter: sameSize,
    failure: /resolved[\s\S]*instead of rejecting/i,
  },
  {
    name: "descriptor post-check",
    file: agent,
    edits: [["if (!signal.aborted) await original.check();", "void original;"]],
    tests: [agent],
    filter: large,
    failure: /expected 422 to be 409/i,
  },
  {
    name: "final Speech identity check",
    file: agent,
    edits: [
      [
        "const verified = await resolveOriginal(location, identity, signal);\n        await verified.file.close();\n        signal.throwIfAborted();\n        if (transcript.audioSha256",
        "signal.throwIfAborted();\n        if (transcript.audioSha256",
      ],
    ],
    tests: [agent],
    filter: large,
    failure: /expected 200 to be 409/i,
  },
  {
    name: "descriptor real-video refusal",
    file: media,
    edits: [
      [
        "await withInput((input) => rejectVideo(input, format, executable, signal));",
        "await withInput((input) => input.kind === 'descriptor' ? Promise.resolve() : rejectVideo(input, format, executable, signal));",
      ],
    ],
    tests: [media, agent],
    filter: video,
    failure: /resolved[\s\S]*instead of rejecting|expected 200 to be 422/i,
    minimumFailures: 2,
  },
  {
    name: "distinct preview hash",
    file: media,
    edits: [
      [
        'createHash("sha256").update(preview).digest("hex") === originalSha256',
        "false",
      ],
    ],
    tests: [media],
    filter: tiny,
    failure: /expected true to be false/i,
    minimumFailures: 2,
  },
  {
    name: "preview length bound",
    file: media,
    edits: [["pcm.subarray(0, AudioPreviewLimitMs * 16)", "pcm"]],
    tests: [media],
    filter: "derives a bounded preview",
    failure: /expected .* to be 240044/i,
  },
  {
    name: "decoder output bound",
    file: media,
    edits: [["stdoutBytes + chunk.byteLength > maxOutputBytes", "false"]],
    tests: [media],
    filter: "refuses oversized decoder output",
    // Vitest truncates the actual error message in its rejection diagnostic.
    failure:
      /throw error matching .*output limit.*but got .Audio duration cannot exceed 30 minut/i,
  },
  {
    name: "duration bound",
    file: media,
    edits: [
      ["sampleCount > (MaxAudioDurationMs * sampleRate) / 1000", "false"],
      ["durationMs > MaxAudioDurationMs", "false"],
    ],
    tests: [media],
    filter: duration,
    failure: /resolved[\s\S]*instead of rejecting/i,
  },
  {
    name: "provider transcript original hash",
    file: speech,
    edits: [
      [
        "audioSha256: audioSha256(),",
        'audioSha256: createHash("sha256").update(wav).digest("hex"),',
      ],
    ],
    tests: [speech],
    filter: provenance,
    failure: /expected .* to be /i,
  },
  {
    name: "agent transcript hash before cloud write",
    file: agent,
    edits: [["transcript.audioSha256 !== identity.sha256", "false"]],
    tests: [agent],
    filter: large,
    failure: /to have a length of /i,
  },
];

requireClean();
const scratch = mkdtempSync(join(tmpdir(), "research-214-mutation-"));
let sequence = 0;
function test(item, mutant) {
  const report = join(scratch, `report-${++sequence}.json`);
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    ...item.tests.map((file) => file + ".test.ts"),
    "-t",
    item.filter,
    "--reporter=json",
    "--outputFile",
    report,
  ];
  console.log(
    `${item.name}: ${mutant ? "mutant" : "restored"} ${JSON.stringify(args)}`,
  );
  const start = Date.now();
  const child = spawnSync(process.execPath, args, { stdio: "inherit" });
  console.log(`exit=${child.status} elapsedMs=${Date.now() - start}`);
  if (child.error || child.signal || child.status === null)
    throw new Error("Test runner did not exit normally");
  const result = JSON.parse(readFileSync(report, "utf8"));
  const assertions = result.testResults.flatMap(
    (suite) => suite.assertionResults,
  );
  const failed = assertions.filter(
    (assertion) => assertion.status === "failed",
  );
  const passed = assertions.filter(
    (assertion) => assertion.status === "passed",
  );
  if (!mutant) {
    if (
      child.status !== 0 ||
      !result.success ||
      failed.length ||
      !passed.length
    )
      throw new Error("Restored regression did not pass: " + item.name);
    return;
  }
  for (const assertion of failed)
    console.log(
      assertion.fullName + "\n" + assertion.failureMessages.join("\n"),
    );
  if (
    child.status !== 1 ||
    result.success ||
    failed.length < (item.minimumFailures ?? 1) ||
    result.numFailedTests !== failed.length ||
    failed.some(
      (assertion) =>
        !assertion.fullName.includes(item.filter) ||
        !item.failure.test(assertion.failureMessages.join("\n")),
    )
  )
    throw new Error(
      "Mutant did not fail at its intended assertion: " + item.name,
    );
}

try {
  for (const item of cases) {
    const file = item.file + ".ts";
    const saved = readFileSync(file, "utf8");
    let mutant = saved;
    for (const [before, after] of item.edits) {
      if (mutant.split(before).length !== 2)
        throw new Error("Mutation must match exactly once: " + item.name);
      mutant = mutant.replace(before, after);
    }
    try {
      writeFileSync(file, mutant);
      test(item, true);
    } finally {
      writeFileSync(file, saved);
    }
    requireClean();
    test(item, false);
    requireClean();
  }
  console.log(
    "All #214 mutants failed at their intended assertions and restored tests passed.",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
