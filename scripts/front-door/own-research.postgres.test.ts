// script-to-timeline #2055: Authoring's real client against Research's real private
// listener, on one database, in real Chromium. Synthetic people, words and media.
// Only the program that reads media files is a stand-in; it records what it is given.
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
} from "@research-video/contracts";
import {
  canRunStack,
  startStack,
  type Person,
  type SignedIn,
  type Stack,
} from "./stack.ts";

const hostSecret = "synthetic-host-research-bearer";
const credentialPath = "/internal/authoring/v1/credential";
const mediaTool = `#!/usr/bin/env node
const fs = require("node:fs");
const lines = require("node:readline").createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await lines.next()).value);
(async () => {
  const { action, pin, rowId, payloadId, privateResearchOrigin } = await next();
  const note = { action, argv: process.argv.slice(2), bearer: process.env.VERA_RESEARCH_BEARER ?? null };
  const rate = { numerator: 24, denominator: 1 };
  if (action === "prepare_clip_audio") {
    process.stderr.write("request-research-credential\\n");
    const { bearer } = await next();
    const response = await fetch(privateResearchOrigin + "/api/projects/" + pin.researchProjectId + "/clips/cut", {
      method: "POST", headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
      body: JSON.stringify({ clipIds: [pin.clipId], expectedClipVersion: pin.clipVersion, authorizationConfirmed: true }) });
    Object.assign(note, { sent: bearer, answered: response.status, code: (await response.json()).error?.code });
  }
  fs.appendFileSync(__dirname + "/calls.jsonl", JSON.stringify(note) + "\\n");
  if (action !== "resolve") process.exit(4);
  // Match the real resolver's evidence for this synthetic 48-frame silent cut.
  // An empty audio map proves silence. An absent map cannot verify audio policy.
  const { createHash } = require("node:crypto");
  const fingerprint = (part) => "sha256:" + createHash("sha256")
    .update(JSON.stringify([part, pin.researchProjectId, pin.clipId, pin.clipVersion])).digest("hex");
  const contentHash = fingerprint("synthetic cut");
  const probeHash = fingerprint("synthetic probe");
  const frameCount = 48;
  const zero = { numerator: 0, denominator: 1 };
  const sourceFrameMap = {
    packageFrameZeroLogicalFrame: 0,
    packageVideoPtsOrigin: zero,
    loggedTimeAtPackageFrameZero: zero,
    decodedPackageFrameRate: rate,
    decodedPackageFrameCount: frameCount,
    packageVideoTimeBase: { numerator: 1, denominator: 24 },
    sourceAudioStreamMappings: [],
    descriptorHash: probeHash,
    probeHash,
  };
  console.log(JSON.stringify({
    binding: { clipId: pin.clipId, clipVersion: pin.clipVersion, mediaReferenceId: pin.clipId,
      loggedStartFrame: 0, loggedEndFrame: frameCount },
    sourceFrameMap,
    descriptor: {
      owner: { kind: "visual_only_block", blockId: rowId },
      payloadId,
      mediaReferenceId: pin.clipId,
      sourceSnapshot: {
        system: "research", snapshotId: pin.clipId, version: pin.clipVersion,
        packageId: pin.clipId, contentHash, probeHash,
      },
      logicalSourceBounds: { startFrame: 0, endFrame: frameCount, frameRate: rate },
      sourceFrameMap,
      occurrenceSourceInFrame: 0,
      selectedSourceRange: { startFrame: 0, endFrame: frameCount },
      preparedMediaRequirementKey: null,
    },
  }));
  process.exit(0);
})();
`;

type Row = {
  id: string;
  type: string;
  version: number;
  text?: string;
  tokens?: { id: string }[];
  primaryVisualSequence?: { version: number };
  overlayEvents?: { quoteBox?: unknown }[];
  researchClip?: { clipId: string };
  frameBinding?: unknown;
  payload?: { payloadId: string };
  visualOnlyTiming?: {
    selectedSourceRange?: { startFrame: number; durationFrames: number };
  };
};
type Head = {
  revision: number;
  digest: string;
  document: { rowEditRevision?: number; activeDraft: { blocks: Row[] } };
};
type Sent = { path: string; method: string; bearer?: string; person?: string };

describe.skipIf(!canRunStack)(
  "each person's own Research access, through both real services",
  () => {
    let stack: Stack;
    let browser: Browser;
    let root: string;
    let owner: SignedIn;
    let editor: SignedIn;
    /** Everything Authoring sent to Research, and whose credential it carried. */
    const sent: Sent[] = [];
    const issuedTo = new Map<string, string>();
    const reads = () => sent.filter(({ path }) => path !== credentialPath);

    beforeAll(async () => {
      vi.stubEnv("VERA_RESEARCH_BEARER", hostSecret);
      root = await mkdtemp(join(await realpath(tmpdir()), "vera-own-access-"));
      await mkdir(join(root, "media"));
      await mkdir(join(root, "exports"));
      await mkdir(join(root, "prepared"));
      const python = join(root, "media-tool");
      await writeFile(python, mediaTool, { mode: 0o700 });
      const executablePath = process.env.VERA_CHROMIUM_PATH;
      [stack, browser] = await Promise.all([
        startStack(undefined, undefined, {
          research: {
            python,
            mediaRoot: join(root, "media"),
            exportRoot: join(root, "exports"),
            preparedRoot: join(root, "prepared"),
          },
        }),
        chromium.launch(executablePath ? { executablePath } : {}),
      ]);
      // Authoring runs in this process, so its requests can be read as they leave.
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith(stack.researchOrigin))
          return realFetch(input, init);
        const path = new URL(url).pathname;
        const request = new Request(input, init);
        const bearer = request.headers.get("authorization") ?? undefined;
        sent.push({
          path,
          method: request.method,
          ...(bearer && { bearer, person: issuedTo.get(bearer) ?? "unknown" }),
        });
        const response = await realFetch(input, init);
        const issued = response.headers.get("x-vera-research-credential");
        if (path === credentialPath && issued)
          issuedTo.set(
            `Bearer ${issued}`,
            (JSON.parse(String(init?.body)) as { personId: string }).personId,
          );
        return response;
      });
      owner = await stack.signIn("owner");
      editor = await stack.signIn("editor");
    }, 120_000);
    afterAll(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await browser?.close();
      await stack?.stop();
      if (root) await rm(root, { recursive: true, force: true });
    }, 60_000);

    const head = async (project: string) =>
      (await (
        await stack.call(
          owner,
          "GET",
          `/authoring/projects/${project}/document`,
        )
      ).json()) as Head;
    const rows = async (project: string) =>
      (await head(project)).document.activeDraft.blocks;
    const footage = async (project: string, clipId: string) =>
      (await rows(project)).filter(
        (row) => row.researchClip?.clipId === clipId,
      );

    /** One logged transcript clip and one quote, saved in Research itself. */
    async function logged(project: string) {
      const actor = stack.actor("owner", owner);
      const words = {
        language: "en",
        text: "Boats leave the harbor",
        trackId: randomUUID(),
        trackVersion: 1,
        timingPrecision: "cue" as const,
      };
      const clip = await stack.catalog.createClipCandidate(
        actor,
        project,
        CreateClipCandidateRequestSchema.parse({
          idempotencyKey: `own-access-${project}`,
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Harbor at dawn",
            sourceLanguage: "en",
          },
          selection: {
            selectionType: "transcript_range",
            trackId: words.trackId,
            transcriptVersion: 1,
            firstSegmentId: randomUUID(),
            lastSegmentId: randomUUID(),
            transcriptStartMs: 1_000,
            transcriptEndMs: 3_000,
            exportStartMs: 1_000,
            exportEndMs: 3_000,
            text: words.text,
            timingPrecision: "cue",
          },
          languageEvidence: {
            schemaVersion: 2,
            native: { ...words, role: "native" },
            english: {
              ...words,
              role: "english",
              sourceTrackId: words.trackId,
            },
          },
          notes: "Opening",
          tags: ["Harbor"],
        }),
      );
      const source = await stack.catalog.library.createSource(
        actor,
        project,
        CreateSourceRequestSchema.parse({
          kind: "web_page",
          bibliography: {
            title: { value: "The Harbor Ledger", state: "confirmed" },
            url: { value: "https://example.test/ledger", state: "confirmed" },
          },
          details: {},
        }),
      );
      const quote = await stack.catalog.library.createItem(
        actor,
        project,
        CreateItemRequestSchema.parse({
          kind: "quote",
          sourceId: source.id,
          content: { text: "A quiet clue surfaced." },
        }),
      );
      return { clip, quote };
    }

    async function open(who: Person, project: string) {
      stack.next.who = who;
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      await page.goto(`${stack.origin}/p/${project}/authoring?panel=library`);
      await page.locator('#next-frame[data-state="ready"]').waitFor();
      return page;
    }
    const panel = (page: Page) =>
      page.locator("[data-next-occurrence-footage]");
    const range = (page: Page) =>
      panel(page).locator("[data-occurrence-range]").innerText();

    /** As the page does before it changes a script. */
    async function writing(who: SignedIn, project: string) {
      const lease = await stack.call(
        who,
        "POST",
        `/authoring/projects/${project}/write-session`,
        {},
      );
      expect(lease.status).toBe(200);
      const { writeSessionId } = (await lease.json()) as {
        writeSessionId: string;
      };
      return { "x-vera-write-session": writeSessionId };
    }

    /** The first placement, through the host itself: for a person in several
     * projects, the Library opens once the script uses one of them. */
    async function placeFirst(
      project: string,
      clip: { id: string; version: number },
    ) {
      const session = await writing(editor, project);
      const { document } = await head(project);
      const placed = await stack.call(
        editor,
        "POST",
        "/authoring/research-insert",
        {
          timelineProjectId: project,
          researchProjectId: project,
          clipId: clip.id,
          clipVersion: clip.version,
          document,
          expectedDocumentRevision: document.rowEditRevision ?? 0,
          placement: {
            kind: "gap",
            destination: {
              sectionId: document.activeDraft.blocks[0]!.id,
              afterRowId: null,
              beforeRowId: document.activeDraft.blocks[1]!.id,
            },
          },
        },
        session,
      );
      const result = (await placed.json()) as { ok?: boolean };
      expect(result, JSON.stringify(result).slice(0, 500)).toMatchObject({
        ok: true,
      });
      const row = (result as unknown as Head).document.activeDraft.blocks.find(
        ({ researchClip }) => researchClip?.clipId === clip.id,
      )!;
      const live = await stack.edit(editor, project);
      await live.change((held) => {
        held.activeDraft.blocks.splice(1, 0, row as Row & { text: string });
      });
      live.close();
      await expect
        .poll(async () => (await footage(project, clip.id)).length, {
          timeout: 20_000,
        })
        .toBe(1);
      return row.id;
    }

    async function editTogether(project: string) {
      const { clip, quote } = await logged(project);
      const firstRow = await placeFirst(project, clip);
      const a = await open("editor", project);
      const b = await open("owner", project);
      let loads = 0;
      b.on("framenavigated", () => loads++);
      const slow = { timeout: 20_000 };

      // The first row was inserted without a browser, so no automatic
      // preparation started. Keep exercising the explicit Bind control there.
      const firstFootageCard = `[data-z31-footage][data-z31-row="${firstRow}"]`;
      for (const page of [b, a]) {
        await page.locator(firstFootageCard).click();
        await panel(page).waitFor();
      }
      await a.locator("[data-occurrence-bind]").click(slow);
      await expect.poll(() => range(b), slow).toContain("Frames 0–48");
      await expect
        .poll(
          async () =>
            (await footage(project, clip.id)).find(({ id }) => id === firstRow)
              ?.frameBinding,
          slow,
        )
        .toMatchObject({ clipId: clip.id });
      await a.locator("[data-occurrence-preview-close]").click();
      await b.locator("[data-occurrence-preview-close]").click();

      // Place the clip in the browser. The other page draws it.
      const card = a.locator(`[data-z41-card="${clip.id}"]`);
      await card.waitFor(slow);
      await card.locator("[data-fplace]").focus();
      await a.keyboard.press("Enter");
      const dialog = a.getByRole("dialog", { name: "Place in script" });
      await dialog.getByRole("radio", { name: /At the start, before/ }).check();
      await dialog.locator("[data-placego]").click();
      await expect
        .poll(() => b.locator("[data-z31-footage]").count(), slow)
        .toBe(2);
      const placed = async () =>
        (await footage(project, clip.id)).find(({ id }) => id !== firstRow);
      await expect.poll(async () => !!(await placed()), slow).toBe(true);
      const footageCard = `[data-z31-footage][data-z31-row="${(await placed())!.id}"]`;

      // A browser gap placement prepares verified footage automatically.
      for (const page of [b, a]) {
        await page.locator(footageCard).click();
        await panel(page).waitFor();
      }
      await expect.poll(() => range(b), slow).toContain("Frames 0–48");
      await expect
        .poll(async () => (await placed())!.frameBinding, slow)
        .toMatchObject({ clipId: clip.id });
      await expect
        .poll(() => a.locator("[data-occurrence-bind]").isHidden(), slow)
        .toBe(true);

      // Trim one frame off its end.
      await a.locator("[data-occurrence-toggle]").click();
      await expect
        .poll(() => a.locator("#occurrence-out").isEnabled(), slow)
        .toBe(true);
      await a.locator("#occurrence-out").focus();
      await a.keyboard.press("ArrowLeft");
      await a.keyboard.press("Tab");
      await expect.poll(() => range(b), slow).toContain("Frames 0–47");
      const frames = async () =>
        (await placed())!.visualOnlyTiming?.selectedSourceRange;
      await expect
        .poll(frames, slow)
        .toEqual({ startFrame: 0, durationFrames: 47 });
      await a.locator("[data-occurrence-preview-close]").click();
      await b.locator("[data-occurrence-preview-close]").click();
      return { a, b, quote, footageCard, frames, loads: () => loads };
    }

    it("shows one person's placement, binding, trim and quote on the other's open page, in two projects", async () => {
      const second = await stack.addProject(owner);
      await stack.invite("editor", second);
      for (const project of [stack.projectId, second]) {
        const before = sent.length;
        const { a, b, quote, loads } = await editTogether(project);
        const narrated = (await rows(project)).find(
          ({ type }) => type === "narration",
        )!;
        const first = narrated.text!.split(" ")[0]!;
        await a.evaluate(
          ([id, length]) => {
            const words = document.querySelector<HTMLElement>(
              `[data-prose="${id}"][contenteditable]`,
            )!;
            words.focus();
            const text = document
              .createTreeWalker(words, NodeFilter.SHOW_TEXT)
              .nextNode()!;
            document
              .getSelection()!
              .setBaseAndExtent(text, 0, text, Number(length));
          },
          [narrated.id, first.length] as const,
        );
        // With words selected, one click places the quote: no dialog to confirm.
        const place = a.locator(
          `[data-z42-card="${quote.id}"] [data-q30place]`,
        );
        await expect
          .poll(() => place.innerText(), { timeout: 20_000 })
          .toBe("Add to selected words");
        await place.click();
        const boxes = async () =>
          (await rows(project))
            .find(({ id }) => id === narrated.id)!
            .overlayEvents!.filter(({ quoteBox }) => quoteBox).length;
        await expect.poll(boxes, { timeout: 20_000 }).toBe(1);
        await expect
          .poll(
            () =>
              b.evaluate(
                // The page's own script, whatever it is called: another copy of it
                // would start the editor a second time.
                `import(document.querySelector('script[type="module"][src]').src).then(app => app.currentProject().head.document
                  .activeDraft.blocks.find(row => row.id === "${narrated.id}").overlayEvents.filter(event => event.quoteBox).length)`,
              ),
            { timeout: 20_000 },
          )
          .toBe(1);
        expect(loads()).toBe(0);
        // Both read Research for themselves. The sound picker lists every project
        // of theirs; clips are only ever read from the script's own.
        const asked = sent.slice(before);
        expect(new Set(asked.flatMap(({ person }) => person ?? []))).toEqual(
          new Set([owner.userId, editor.userId]),
        );
        const other = project === second ? stack.projectId : second;
        const clips = asked.filter(({ path }) => /\/clip/u.test(path));
        expect(clips.length).toBeGreaterThan(0);
        expect(clips.filter(({ path }) => path.includes(other))).toEqual([]);
        await a.context().close();
        await b.context().close();
      }
    }, 180_000);

    it("keeps Undo after every credential was renewed", async () => {
      const project = await stack.addProject(owner);
      await stack.invite("editor", project);
      const { a, b, footageCard, frames, loads } = await editTogether(project);
      const old = reads().findLast(({ person }) => person === editor.userId)!;
      await stack.startPrivateResearch();
      const refused = await fetch(stack.researchOrigin + "/api/projects", {
        headers: { authorization: old.bearer! },
      });
      expect(refused.status).toBe(401);
      const before = sent.length;
      await a.locator("[data-undo]").click();
      await expect
        .poll(frames, { timeout: 20_000 })
        .toEqual({ startFrame: 0, durationFrames: 48 });
      await b.locator(footageCard).click();
      await expect
        .poll(() => range(b), { timeout: 20_000 })
        .toContain("Frames 0–48");
      expect(loads()).toBe(0);
      // Research was read again, with nothing from before.
      const after = sent.slice(before).flatMap(({ bearer }) => bearer ?? []);
      expect(after.length).toBeGreaterThan(0);
      expect(after).not.toContain(old.bearer);
      await a.context().close();
      await b.context().close();
    }, 120_000);

    it("prepares clip sound with the person's credential, and never sends the host's", async () => {
      const project = await stack.addProject(owner);
      const { clip } = await logged(project);
      const { document } = await head(project);
      const row = document.activeDraft.blocks.find(
        ({ type }) => type === "narration",
      )!;
      await mkdir(join(root, "prepared", project));
      await writeFile(
        join(root, "prepared", project, "compiler-dependencies.json"),
        JSON.stringify({
          document: { projectId: project },
          timeline: { frameRate: { numerator: 24, denominator: 1 } },
        }),
      );
      const response = await stack.call(
        owner,
        "POST",
        "/authoring/research-clip-audio-prepare",
        {
          timelineProjectId: project,
          researchProjectId: project,
          clipId: clip.id,
          clipVersion: clip.version,
          authorizationConfirmed: true,
          document,
          expectedDocumentRevision: document.rowEditRevision ?? 0,
          cueId: randomUUID(),
          acknowledgeNarrationOverlap: true,
          placement: {
            kind: "selected_words",
            rowId: row.id,
            expectedRowVersion: row.version,
            expectedSequenceVersion: row.primaryVisualSequence!.version,
            startTokenId: row.tokens![0]!.id,
            endTokenId: row.tokens![0]!.id,
          },
        },
        await writing(owner, project),
      );
      // Research has no source videos here, so it admits the person and then
      // says that it cannot cut.
      expect(response.status, await response.text()).toBe(422);
      const calls = (await readFile(join(root, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const sound = calls.filter(
        ({ action }) => action === "prepare_clip_audio",
      );
      expect(sound).toHaveLength(1);
      expect(sound[0]).toMatchObject({ bearer: null, answered: 503 });
      expect(issuedTo.get(`Bearer ${String(sound[0]!.sent)}`)).toBe(
        owner.userId,
      );
      expect(JSON.stringify(sound[0]!.argv)).not.toContain(sound[0]!.sent);
      expect(JSON.stringify(calls.map(({ argv, sent }) => [argv, sent])))
        .not //
        .toContain(hostSecret);
      expect(reads().length).toBeGreaterThan(0);
      for (const { bearer, person } of reads()) {
        expect(bearer).not.toContain(hostSecret);
        expect([owner.userId, editor.userId]).toContain(person);
      }
    }, 60_000);

    it("refuses a label change, because the private listener only reads", async () => {
      const project = await stack.addProject(owner);
      const { clip } = await logged(project);
      const before = sent.length;
      const response = await stack.call(
        owner,
        "POST",
        "/authoring/research-clip-label",
        {
          timelineProjectId: project,
          researchProjectId: project,
          clipId: clip.id,
          expectedVersion: clip.version,
          action: "add",
          label: "Boats",
        },
        await writing(owner, project),
      );
      expect(response.ok).toBe(false);
      expect(
        await stack.catalog.getClipCandidate(
          stack.actor("owner", owner),
          project,
          clip.id,
        ),
      ).toMatchObject({ version: clip.version, tags: ["Harbor"] });
      // Asked directly, with a credential that is good for reading.
      const { bearer } = sent.slice(before).findLast(({ bearer }) => bearer)!;
      const patched = await fetch(
        `${stack.researchOrigin}/api/projects/${project}/clips/${clip.id}`,
        {
          method: "PATCH",
          headers: {
            authorization: bearer!,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            expectedVersion: clip.version,
            notes: "Opening",
            tags: ["Harbor", "Boats"],
          }),
        },
      );
      expect(patched.status).toBe(404);
    }, 60_000);

    it("refuses a removed person at once, and their old credential after they are invited again", async () => {
      const project = await stack.addProject(owner);
      await stack.invite("editor", project);
      await logged(project);
      const catalog = `/authoring/research/${project}/projects/${project}/clips`;
      const read = () => stack.call(editor, "GET", catalog);
      const allowed = await read();
      expect(allowed.status, await allowed.text()).toBe(200);
      const old = reads().findLast(({ person }) => person === editor.userId)!;
      const direct = (path: string) =>
        fetch(stack.researchOrigin + path, {
          headers: { authorization: old.bearer! },
        }).then(({ status }) => status);
      const clips = `/api/authoring/projects/${project}/clip-catalog`;
      expect(await direct(clips)).toBe(200);
      const before = sent.length;
      await stack.removeEditor(project);
      expect((await read()).status).toBe(403);
      expect(sent.slice(before).filter(({ path }) => path === clips)).toEqual(
        [],
      );
      expect(await direct(clips)).toBe(403);
      await stack.invite("editor", project);
      expect(await direct(clips)).toBe(403);
      editor = await stack.signIn("editor");
      const again = await read();
      expect(again.status, await again.text()).toBe(200);
    }, 60_000);
  },
);
