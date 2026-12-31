import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalStagedUploadUrlIssuer } from "@research-video/storage";
import { fileSecrets } from "../../scripts/pilot-host/shared-start.ts";
import { supervise } from "../../scripts/pilot-host/cli.ts";
import { RotatingLog } from "../../scripts/pilot-host/files.ts";
import {
  LogRedactor,
  maxLogLine,
  redactText,
  secretsIn,
} from "../../scripts/pilot-host/log-redaction.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const token = () => randomBytes(32).toString("base64url");
const jwt = () =>
  [
    b64({ alg: "RS256" }),
    b64({ email: "friend@example.test" }),
    createHmac("sha256", "synthetic").update("x").digest("base64url"),
  ].join(".");

/** Lines a child could plausibly print, with the parts that must not survive. */
async function samples() {
  const issuer = new LocalStagedUploadUrlIssuer(
    "https://research.example/cloud-api/",
    "synthetic-signing-secret-of-at-least-32-bytes",
  );
  const link = await issuer.issuePutUrl({
    objectKey: "projects/synthetic/transcripts/english.json",
    projectId: randomUUID(),
    expiresInSeconds: 60,
  });
  const grant = link.split("__objects/")[1]!;
  const access = jwt();
  const session = token();
  const code = randomUUID();
  const hex = randomBytes(32).toString("hex");
  const basic = Buffer.from("client:short-pw").toString("base64");
  const list: { line: string; secrets: string[] }[] = [
    {
      line: `2026-12-16T10:00:00Z ERR error="context canceled" dest=${link} event=0`,
      secrets: [grant, ...grant.split(".")],
    },
    {
      line: `PUT /cloud-api/__objects/${grant} 200`,
      secrets: grant.split("."),
    },
    {
      line: `GET /auth/callback?code=${code}&state=${session}`,
      secrets: [code, session],
    },
    {
      line: `next=%2Fauth%2Fcallback%3Fcode%3D${code}%26state%3Dshort-state`,
      secrets: [code, "short-state"],
    },
    {
      line: `redirect https://idp.example/x?${code}#frag-secret`,
      secrets: [code, "frag-secret"],
    },
    { line: `Cf-Access-Jwt-Assertion: ${access}`, secrets: access.split(".") },
    { line: `verify failed for ${access}`, secrets: access.split(".") },
    {
      line: `  cookie: '__Host-vera_session=${session}; other=tiny-value',`,
      secrets: [session, "tiny-value"],
    },
    {
      line: `Authorization: Basic ${basic}`,
      secrets: [basic],
    },
    { line: `sent bearer ${session} upstream`, secrets: [session] },
    {
      line: "connect postgresql://vera:p@ss-w0rd@127.0.0.1:5432/vera failed",
      secrets: ["p@ss-w0rd", "ss-w0rd"],
    },
    {
      line: `{"clientSecret":"tiny secret","refresh_token":"abc123"}`,
      secrets: ["tiny secret", "abc123"],
    },
    {
      line: `{\\"api_key\\":\\"abc123xyz\\"}`,
      secrets: ["abc123xyz"],
    },
    {
      line: `password=\u001b[31mhunter2-color\u001b[0m`,
      secrets: ["hunter2-color"],
    },
    { line: `digest ${hex}`, secrets: [hex] },
    { line: `opaque ${session}`, secrets: [session] },
    {
      line: "using setting value literal-env-value here",
      secrets: ["literal-env-value"],
    },
  ];
  return list;
}
const env = { COGNITO_CLIENT_SECRET: "literal-env-value" };

describe("child output redaction", () => {
  it("removes every synthetic secret at every chunk boundary", async () => {
    for (const { line, secrets } of await samples()) {
      const bytes = Buffer.from(`before\n${line}\nafter\n`);
      for (let cut = 1; cut < bytes.length; cut++) {
        const redactor = new LogRedactor(secretsIn(env));
        const output =
          redactor.push(bytes.subarray(0, cut)) +
          redactor.push(bytes.subarray(cut)) +
          redactor.end();
        for (const secret of secrets)
          if (output.includes(secret))
            throw new Error(`cut ${cut} exposed ${secret} from ${line}`);
        expect(output.startsWith("before\n")).toBe(true);
        expect(output.endsWith("\nafter\n")).toBe(true);
      }
    }
  });

  it("releases nothing from an unfinished line and withholds overlong ones", () => {
    const redactor = new LogRedactor();
    expect(redactor.push(Buffer.from("cookie: abc"))).toBe("");
    expect(redactor.push(Buffer.from("def\n"))).toBe("cookie: [redacted]\n");
    const secret = token();
    expect(redactor.push(Buffer.from("x ".repeat(maxLogLine)))).toBe("");
    expect(redactor.push(Buffer.from(secret.slice(0, 20)))).toBe("");
    expect(redactor.push(Buffer.from(`${secret.slice(20)}\nnext\n`))).toBe(
      "[a long line was withheld]\nnext\n",
    );
  });

  it("removes a private key that spans lines", () => {
    const body = randomBytes(20).toString("hex").slice(0, 24);
    expect(
      redactText(
        `a\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nb\n`,
      ),
    ).toBe("a\n[redacted]\nb\n");
  });

  it("keeps what an operator needs to diagnose a fault", () => {
    const id = randomUUID();
    for (const line of [
      "2026-12-16T10:00:00Z INF Registered tunnel connection connIndex=0 ip=198.51.100.7 location=ewr01 protocol=quic",
      `2026-12-16T10:00:00Z INF Generated Connector ID: ${id}`,
      '2026-12-16T10:00:00Z ERR error="dial tcp 127.0.0.1:43211: connect: connection refused" originService=http://127.0.0.1:43211',
      "Error: relation missing in 0101_chrome_connection_admission",
      "    at async startStandaloneCloudApi (/repo/apps/cloud-api/src/runtime.ts:12:3)",
      "  code: 'ECONNREFUSED',",
    ])
      expect(redactText(line)).toBe(`${line}\n`);
  });

  it("reads literal secrets from settings but not secret file paths", () => {
    const secrets = secretsIn({
      PILOT_PG_URL: "postgresql://vera:p%40ss-word@127.0.0.1:5432/vera",
      LOCAL_SIGNING_SECRET: "a-signing-secret",
      PILOT_BACKUP_KEY_FILE: "/private/backup.key",
      CLOUD_API_PORT: "43211",
    });
    expect(secrets).toContain("p@ss-word");
    expect(secrets).toContain("p%40ss-word");
    expect(secrets).toContain("a-signing-secret");
    expect(secrets.join(" ")).not.toMatch(/backup\.key|43211/u);
  });
});

it("keeps secrets from a supervised child out of the active and rotated logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-log-redaction-"));
  roots.push(root);
  const list = await samples();
  // Write each line in two separately flushed pieces, on both streams, and end
  // with an unterminated line right before exiting.
  const script = `
    const lines = JSON.parse(process.env.SYNTHETIC_LINES);
    const pause = () => new Promise((done) => setTimeout(done, 4));
    for (const line of lines) for (const out of [process.stdout, process.stderr]) {
      const text = "marker " + line + "\\n", cut = Math.floor(text.length * 0.6);
      out.write(text.slice(0, cut)); await pause(); out.write(text.slice(cut)); await pause();
    }
    process.stdout.write("final " + lines[0]);`;
  const code = await supervise({
    name: "synthetic child",
    command: process.execPath,
    args: ["--input-type=module", "-e", script],
    env: {
      ...env,
      SYNTHETIC_LINES: JSON.stringify(list.map(({ line }) => line)),
    },
    log: new RotatingLog(join(root, "api.log"), 500, 50),
  });
  expect(code).toBe(1); // An exit nobody requested makes launchd restart it.
  const files = await readdir(root);
  expect(files.length).toBeGreaterThan(2);
  const text = (
    await Promise.all(files.map((file) => readFile(join(root, file), "utf8")))
  ).join("");
  expect(text.match(/marker /gu)).toHaveLength(list.length * 2);
  expect(text).toContain("final 2026-12-16T10:00:00Z ERR");
  for (const secret of list.flatMap(({ secrets }) => secrets))
    expect(text).not.toContain(secret);
}, 30_000);

it("keeps the front door services' file secrets out of their logs", async () => {
  const secretsDir = await mkdtemp(join(tmpdir(), "vera-log-files-"));
  roots.push(secretsDir);
  // Each would pass the general patterns, so only knowing the value removes it.
  const held = {
    "research.password": "/plain-words-research",
    "authoring.password": "plain/words%authoring",
    "broker.password": "plain-words-broker",
    "front-door.secret": randomBytes(32).toString("base64url"),
    "intake.token": `ghp_${"aB3".repeat(12)}`,
  };
  for (const [name, text] of Object.entries(held))
    await writeFile(join(secretsDir, name), `${text}\n`, { mode: 0o600 });
  for (const [job, names] of [
    ["api", ["research.password", "front-door.secret"]],
    ["authoring", ["authoring.password", "front-door.secret", "intake.token"]],
  ] as const) {
    const values = names.map((name) => held[name]);
    const root = await mkdtemp(join(tmpdir(), "vera-log-files-"));
    roots.push(root);
    await supervise({
      name: job,
      command: process.execPath,
      args: [
        "-e",
        `for (const v of ${JSON.stringify(values)}) console.log("saw " + v + " and " + encodeURIComponent(v) + " end")`,
      ],
      env: {},
      secrets: await fileSecrets({ secretsDir }, job),
      log: new RotatingLog(join(root, "service.log")),
    });
    const text = await readFile(join(root, "service.log"), "utf8");
    expect(text.match(/saw \[redacted\] and \[redacted\] end/gu)).toHaveLength(
      values.length,
    );
    for (const value of values) {
      expect(text).not.toContain(value);
      expect(text).not.toContain(encodeURIComponent(value));
    }
  }
  await rm(join(secretsDir, "intake.token"));
  expect(await fileSecrets({ secretsDir }, "authoring")).toHaveLength(6);
}, 30_000);
