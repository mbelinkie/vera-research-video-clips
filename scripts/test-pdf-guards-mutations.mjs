// Verify the guards independently in a disposable, unprivileged Linux checkout.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(".");
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !process.env.VERA_GATE_EXECUTION ||
  !root.startsWith("/tmp/vera-validation-managed-")
) {
  throw Error("Use an unprivileged disposable validation checkout.");
}
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");

const api = "apps/cloud-api/src/pdf.test.ts";
const catalog = "packages/catalog/src/project-library.ts";
const assets = "packages/catalog/src/library-pdf-assets.ts";
const contract = "packages/contracts/src/library.ts";
const worker = "packages/media/src/pdf-worker.mjs";
const media = "packages/media/src/pdf-documents.test.ts";
const threshold = "width.asNumber() * height.asNumber() > maxPdfImagePixels";
const relaxedThreshold = "width.asNumber() * height.asNumber() > 100_000_000";
const secondaryCatch = "  } catch {\n    // PDF.js has already opened";
const fatalSecondaryCatch =
  "  } catch (error) {\n    throw error;\n    // PDF.js has already opened";
const scopeTest =
  "retains exact file bytes, verified page count, and scoped reads; rejects unsafe imports and replays";
const captureTest =
  "captures exact text and geometry, reuses the immutable page for another quote, and protects replay and project boundaries";
const cases = [
  [
    "PDF URL early committed replay",
    "apps/cloud-api/src/pdf-import.ts",
    api,
    "replays a saved PDF URL after the origin disappears and rejects mismatched retries",
    "if (existing) return existing;\n    const bytes = await readPublicPdf",
    "if (false && existing) return existing;\n    const bytes = await readPublicPdf",
    /expected 422 to be 201/,
  ],
  [
    "PDF URL committed fingerprint",
    catalog,
    api,
    "replays a saved PDF URL after the origin disappears and rejects mismatched retries",
    "if (receipt.create_fingerprint !== retry.fingerprint) throw conflict();\n    await readPdfAsset",
    "if (false) throw conflict();\n    await readPdfAsset",
    /expected 201 to be 409/,
  ],
  [
    "PDF URL retained document verification",
    catalog,
    api,
    "replays a saved PDF URL after the origin disappears and rejects mismatched retries",
    "if (receipt.create_fingerprint !== retry.fingerprint) throw conflict();\n    await readPdfAsset(this.store, projectId, receipt.id, ref);",
    "if (receipt.create_fingerprint !== retry.fingerprint) throw conflict();",
    /expected 201 to be 503/,
  ],
  [
    "PDF URL catalog write authorization",
    catalog,
    api,
    "scopes PDF URL receipts to actor and project and ignores editable bibliography",
    "return this.write(actor, projectId, async (tx) => {\n      await lockSourceIdentity(tx, projectId);\n      return this.replayPdfUrlImportInTransaction",
    "return catalogTransaction(this.db, async (tx) => {\n      await lockSourceIdentity(tx, projectId);\n      return this.replayPdfUrlImportInTransaction",
    /promise resolved.*instead of rejecting/is,
  ],
  [
    "Still URL catalog write authorization",
    catalog,
    "apps/cloud-api/src/stills.test.ts",
    "scopes URL receipts to the actor and project and refuses non-still keys",
    "return this.write(actor, projectId, async (tx) => {\n      await lockSourceIdentity(tx, projectId);\n      return this.replayStillUrlInTransaction",
    "return catalogTransaction(this.db, async (tx) => {\n      await lockSourceIdentity(tx, projectId);\n      return this.replayStillUrlInTransaction",
    /promise resolved.*instead of rejecting/is,
  ],
  ...[
    [
      api,
      "PDF",
      "scopes PDF URL receipts to actor and project and ignores editable bibliography",
    ],
    [
      "apps/cloud-api/src/stills.test.ts",
      "Still",
      "scopes URL receipts to the actor and project and refuses non-still keys",
    ],
  ].flatMap(([suite, media, test]) => [
    [
      `${media} URL receipt actor scope`,
      catalog,
      suite,
      test,
      "WHERE project_id=$1 AND ${actorColumn}=$2 AND create_idempotency_key=$3",
      "WHERE project_id=$1 AND $2::uuid IS NOT NULL AND create_idempotency_key=$3",
      /expected 2 to be 3/,
    ],
    [
      `${media} URL receipt project scope`,
      catalog,
      suite,
      test,
      "WHERE project_id=$1 AND ${actorColumn}=$2 AND create_idempotency_key=$3",
      "WHERE $1::uuid IS NOT NULL AND ${actorColumn}=$2 AND create_idempotency_key=$3",
      /expected 409 to be 201/,
    ],
  ]),
  [
    "PDF URL final race winner",
    catalog,
    api,
    "returns the committed PDF URL winner when concurrent downloads differ",
    "} else if (submittedUrl !== undefined) {",
    "} else if (false) {",
    /expected 409 to be 201/,
  ],
  [
    "Still URL early committed replay",
    "apps/cloud-api/src/still-import.ts",
    "apps/cloud-api/src/stills.test.ts",
    "imports a public URL once, keeps the retained assets after egress breaks, and records redirect provenance",
    "if (replay) return reply.code(201).send(replay);",
    "if (false && replay) return reply.code(201).send(replay);",
    /expected 422 to be 201/,
  ],
  [
    "Still URL original metadata fingerprint",
    catalog,
    "apps/cloud-api/src/stills.test.ts",
    "replays only an identical idempotent import and rejects divergent retries",
    "if (receipt.create_fingerprint !== retry.fingerprint) throw conflict();\n    return (await readLibraryItemRow",
    "if (false) throw conflict();\n    return (await readLibraryItemRow",
    /expected 201 to be 409/,
  ],
  [
    "Still URL final race winner",
    catalog,
    "apps/cloud-api/src/stills.test.ts",
    "returns the committed URL winner across a final publication race",
    "await validateCapture(tx);\n      const winner = await replay(tx);",
    "await validateCapture(tx);\n      const winner = undefined;",
    /expected 409 to be 201/,
  ],
  [
    "PDF document membership",
    catalog,
    api,
    scopeTest,
    "async getPdfDocument(actor: Actor, projectId: string, sourceId: string) {\n    await this.authorizeRead(actor, projectId);",
    "async getPdfDocument(actor: Actor, projectId: string, sourceId: string) {",
    /expected 200 to be 403/,
  ],
  [
    "PDF URL private DNS admission",
    "packages/providers/src/public-egress.ts",
    api,
    "applies the public egress guard before opening a socket to an unavailable private destination",
    "if (!admitted) {",
    "if (false && !admitted) {",
    /expected .* to match object/s,
  ],
  [
    "PDF retained byte digest",
    assets,
    api,
    "rolls back publication when the pinned PDF bytes do not verify",
    "pdfDigest(object.bytes) !== ref.sha256",
    "false",
    /expected 201 to be 503/,
  ],
  [
    "PDF pinned object version",
    assets,
    api,
    "rejects a wrong retained PDF version even when the bytes and digest match",
    "object.versionId !== ref.versionId ||",
    "",
    /expected 200 to be 503/,
  ],
  [
    "PDF selection original digest",
    catalog,
    api,
    captureTest,
    "if (ref.sha256 !== quote.documentSha256)",
    "if (false)",
    /expected 201 to be 409/,
  ],
  [
    "PDF rectangle page boundary",
    contract,
    "packages/contracts/src/pdf.test.ts",
    "rejects missing or out-of-range page, bad rectangles and missing document digest",
    '({ x, y, width, height }) => x + width <= 1 && y + height <= 1,\n              "Highlight must fit within the image or page."',
    '() => true,\n              "Highlight must fit within the image or page."',
    /expected true to be false/,
  ],
  [
    "PDF idempotency fingerprint",
    catalog,
    api,
    scopeTest,
    "if (existing && existing.create_fingerprint !== retry.fingerprint)",
    "if (false)",
    /expected 201 to be 409/,
  ],
  ...["direct", "later page", "nested form", "inherited resources"].map(
    (label) => [
      `PDF image limit (${label})`,
      worker,
      media,
      `refuses a 600 dpi letter scan ('${label}')`,
      threshold,
      relaxedThreshold,
      /promise resolved.*instead of rejecting/is,
    ],
  ),
  [
    "PDF image limit before publication",
    worker,
    api,
    "refuses an oversized scanned page before publishing a PDF source",
    threshold,
    relaxedThreshold,
    /expected 201 to be 422/,
  ],
  [
    "PDF optional secondary parser (media)",
    worker,
    media,
    "imports a permission-restricted PDF with encrypted object streams",
    secondaryCatch,
    fatalSecondaryCatch,
    /This PDF is damaged or could not be read\./,
  ],
  [
    "PDF optional secondary parser (publication)",
    worker,
    api,
    "publishes and retains an owner-password-only PDF with object streams",
    secondaryCatch,
    fatalSecondaryCatch,
    /This PDF is damaged or could not be read.*expected 422 to be 201/s,
  ],
];

const scratch = mkdtempSync(join(tmpdir(), "research-pdf-mutations-"));
const report = join(scratch, "report.json");
function run(suite, name) {
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      suite,
      "-t",
      name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit", timeout: 60_000 },
  );
  if (result.error) throw result.error;
  if (result.signal) throw Error("Vitest terminated: " + result.signal);
  const json = JSON.parse(readFileSync(report, "utf8"));
  const matching = json.testResults
    .flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(name));
  return { code: result.status, matching };
}
function green(suite, name, stage) {
  const result = run(suite, name);
  if (
    result.code !== 0 ||
    result.matching.length !== 1 ||
    result.matching[0].status !== "passed"
  ) {
    console.error(JSON.stringify(result, null, 2));
    throw Error(stage + " did not pass: " + name);
  }
}
try {
  for (const [label, file, suite, name, before, after, failure] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw Error("Mutation anchor drift: " + label);
    green(suite, name, "Baseline");
    try {
      writeFileSync(file, original.replace(before, after));
      const { code, matching } = run(suite, name);
      if (
        code !== 1 ||
        matching.length !== 1 ||
        matching[0].status !== "failed" ||
        !matching[0].failureMessages.some(
          (message) =>
            /^(AssertionError|Error):/.test(message) && failure.test(message),
        )
      ) {
        console.error(JSON.stringify({ code, matching }, null, 2));
        throw Error("Mutation not rejected by intended assertion: " + label);
      }
      console.log("REJECTED: " + label);
    } finally {
      writeFileSync(file, original);
      if (readFileSync(file, "utf8") !== original)
        throw Error("Restoration failed: " + label);
    }
    green(suite, name, "Restored");
    console.log("RESTORED: " + label);
  }
  if (status()) throw Error("Mutation restoration left dirty checkout");
  console.log(`All ${cases.length} PDF guard mutations rejected and restored.`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
