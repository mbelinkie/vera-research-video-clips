import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { SharedProjectCatalog } from "@research-video/catalog";
import { preparePdfPage } from "@research-video/media/pdf-documents";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  firstPdfLine,
  longPdfFixture,
  ocrPdfFixture,
  pdfFixture,
  restrictedPdfFixture,
  scannedPdfFixture,
  secondPdfLine,
} from "../fixtures/pdf-document.ts";

async function selectText(page: Locator) {
  return page.evaluate((element) => {
    const spans = [...element.querySelectorAll(".pdf-text-layer span")].filter(
      (span) => span.firstChild?.nodeType === Node.TEXT_NODE,
    );
    const first = spans[0]?.firstChild;
    const last = spans.at(-1)?.firstChild;
    if (!first || !last) throw new Error("PDF text layer is empty.");
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(first, 0, last, last.textContent!.length);
    return selection.toString();
  });
}

async function selectAcrossPdfPages(workspace: Locator, reverse: boolean) {
  await workspace.evaluate((root, backward) => {
    const first = root.querySelector(
      '[data-pdf-page="1"] .pdf-text-layer span:last-of-type',
    );
    const second = root.querySelector(
      '[data-pdf-page="2"] .pdf-text-layer span',
    );
    const a = first?.firstChild;
    const b = second?.firstChild;
    if (!a || !b) throw new Error("Adjacent text layers are not ready");
    const range = window.getSelection()!;
    if (backward) range.setBaseAndExtent(b, 7, a, 0);
    else range.setBaseAndExtent(a, 0, b, 7);
  }, reverse);
}

async function highlightsCoverText(page: Locator) {
  return page.evaluate((element) => {
    let canvas = element.querySelector("canvas");
    if (!canvas) {
      const image = element.querySelector("img")!;
      canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d")!.drawImage(image, 0, 0);
    }
    const context = canvas.getContext("2d")!;
    const marks = [...element.querySelectorAll<HTMLElement>(".pdf-highlight")];
    return (
      marks.length > 0 &&
      marks.every(({ style }) => {
        const pixels = context.getImageData(
          Math.floor((parseFloat(style.left) / 100) * canvas.width),
          Math.floor((parseFloat(style.top) / 100) * canvas.height),
          Math.ceil((parseFloat(style.width) / 100) * canvas.width),
          Math.ceil((parseFloat(style.height) / 100) * canvas.height),
        ).data;
        return pixels.some((value, index) => index % 4 === 0 && value < 80);
      })
    );
  });
}

async function pdfWorkspaceScenario(
  page: Page,
  boundaryRegression: boolean,
  tallPageHeight?: 8000 | 14400,
  followup?: "characters" | "rectangles" | "historical" | "restricted",
  viewerCopy = false,
  longReport = false,
  readerCheck?:
    | "keyboard"
    | "review"
    | "cross-page"
    | "preparing"
    | "first-hit"
    | "handles"
    | "selection-edges"
    | "citation"
    | "ocr"
    | "ocr-scan-only",
) {
  const database = await createMigratedCloudTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const cloud = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
  });
  const userId = randomUUID();
  const authorization = `Bearer ${userId}|fixture:pdf-workspace`;
  try {
    const headers = { authorization };
    expect(
      (
        await cloud.inject({
          method: "POST",
          url: "/api/session/register",
          headers,
          payload: { displayName: "PDF researcher" },
        })
      ).statusCode,
    ).toBe(200);
    async function makeProject(name: string) {
      const response = await cloud.inject({
        method: "POST",
        url: "/api/projects",
        headers,
        payload: { name },
      });
      expect(response.statusCode).toBe(201);
      return response.json<{ id: string }>().id;
    }
    const research = await makeProject("PDF research");
    const secondProject = await makeProject("Other research");
    if (readerCheck === "ocr" || readerCheck === "ocr-scan-only") {
      const keyword = await cloud.inject({
        method: "POST",
        url: `/api/projects/${research}/keywords`,
        headers,
        payload: { label: "Scanned evidence", idempotencyKey: randomUUID() },
      });
      expect(keyword.statusCode, keyword.body).toBe(201);
    }
    if (readerCheck === "review") {
      for (const label of [
        "storm surge",
        "tidal flood",
        "infrastructure policy",
        "coastal flooding",
      ]) {
        const keyword = await cloud.inject({
          method: "POST",
          url: `/api/projects/${research}/keywords`,
          headers,
          payload: {
            label,
            idempotencyKey: randomUUID(),
            ...(label === "coastal flooding"
              ? {
                  aliases: [
                    { phrase: "report page", language: "mul" },
                    { phrase: "supporting details", language: "es" },
                  ],
                }
              : {}),
          },
        });
        expect(keyword.statusCode, keyword.body).toBe(201);
      }
    }
    if (readerCheck === "first-hit") {
      for (const label of ["verdict", "section 29"]) {
        const keyword = await cloud.inject({
          method: "POST",
          url: `/api/projects/${research}/keywords`,
          headers,
          payload: { label, idempotencyKey: randomUUID() },
        });
        expect(keyword.statusCode, keyword.body).toBe(201);
      }
    }
    if (longReport) {
      for (const label of [
        "finding",
        "verdict",
        ...Array.from({ length: 28 }, (_, i) => `absent ${i + 1}`),
      ]) {
        const keyword = await cloud.inject({
          method: "POST",
          url: `/api/projects/${research}/keywords`,
          headers,
          payload: { label, idempotencyKey: randomUUID() },
        });
        expect(keyword.statusCode, keyword.body).toBe(201);
      }
    }
    let legacyId: string | undefined;
    let documentGets = 0;
    if (followup === "historical") {
      const base = `/api/projects/${research}`;
      const source = await cloud.inject({
        method: "POST",
        url: `${base}/sources`,
        headers,
        payload: {
          kind: "pdf",
          idempotencyKey: "historical-pdf",
          bibliography: {
            title: { value: "Historical record", state: "confirmed" },
          },
        },
      });
      expect(source.statusCode, source.body).toBe(201);
      legacyId = source.json<{ id: string }>().id;
      const quote = await cloud.inject({
        method: "POST",
        url: `${base}/items`,
        headers,
        payload: {
          sourceId: legacyId,
          kind: "quote",
          idempotencyKey: "historical-quote",
          content: { text: "Previously saved passage" },
        },
      });
      expect(quote.statusCode, quote.body).toBe(201);
    }
    const savedQuotes: unknown[] = [];
    let quotePosts = 0;
    let denyDocument = false;
    let unavailableDocument = false;
    let denyCapture = false;
    let pauseDocument = false;
    let documentRequested = false;
    let resumeDocument!: () => void;
    const resume = new Promise<void>((resolve) => {
      resumeDocument = resolve;
    });
    await page.context().route("**/cloud-api/api/**", async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      const url = target.pathname.slice("/cloud-api".length) + target.search;
      if (
        request.method() === "GET" &&
        url.endsWith(`/pdfs/${legacyId}/document`)
      )
        documentGets++;
      if (url.endsWith("/quotes") && request.method() === "POST") quotePosts++;
      if (
        url.endsWith("/quotes") &&
        request.method() === "POST" &&
        denyCapture
      ) {
        await route.fulfill({
          status: 403,
          json: {
            error: {
              code: "forbidden",
              message: "PDF capture denied.",
              retryable: false,
            },
          },
        });
        return;
      }
      if (url.endsWith("/document") && denyDocument) {
        await route.fulfill({
          status: 403,
          json: {
            error: {
              code: "forbidden",
              message: "PDF access denied.",
              retryable: false,
            },
          },
        });
        return;
      }
      if (url.endsWith("/document") && unavailableDocument) {
        await route.fulfill({
          status: 503,
          json: {
            error: {
              code: "pdf_asset_unavailable",
              message: "PDF temporarily unavailable.",
              retryable: true,
            },
          },
        });
        return;
      }
      if (url.endsWith("/document") && pauseDocument) {
        documentRequested = true;
        await resume;
      }
      const response = await cloud.inject({
        method: request.method() as "GET" | "POST" | "PATCH" | "DELETE",
        url,
        headers: await request.allHeaders(),
        ...(request.postDataBuffer()
          ? { payload: request.postDataBuffer()! }
          : {}),
      });
      if (url.endsWith("/quotes") && response.statusCode === 201)
        savedQuotes.push(response.json());
      if (url.endsWith("/pdfs/from-file") && response.statusCode === 201) {
        // This inject-only fixture has no runtime pump. Drive the actual
        // durable catalog claim/finish path before opening the reader.
        // The 300-page fixture's generated page contents are known; use
        // a fixture-only metadata adapter for pages after the real thumbnail
        // so the indexing performance scenario does not benchmark 300 workers.
        while (
          readerCheck !== "preparing" &&
          (await catalog.library.runPdfPreparationOnce(
            longReport
              ? (bytes, n) =>
                  n === 1
                    ? preparePdfPage(bytes, n)
                    : Promise.resolve({
                        hasText: n % 10 !== 0,
                        label: null,
                        thumbnail: null,
                      })
              : preparePdfPage,
          ))
        ) {}
      }
      await route.fulfill({
        status: response.statusCode,
        body: response.rawPayload,
        ...(response.headers.etag
          ? { headers: { etag: String(response.headers.etag) } }
          : {}),
        ...(response.headers["content-type"]
          ? { contentType: String(response.headers["content-type"]) }
          : {}),
      });
    });

    await page.goto("/");
    await page.getByLabel("Development session credential").fill(authorization);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByLabel("Target project").selectOption(research);
    const workspace = page.getByLabel("PDF workspace");
    if (followup === "historical") {
      const source = page.getByRole("button", {
        name: "Historical record",
        exact: true,
      });
      for (let opening = 1; opening <= 2; opening++) {
        await source.click();
        await expect(workspace.getByRole("alert")).toContainText(
          "This source has no stored PDF. Add the PDF again from Sources",
        );
        await expect(
          workspace.getByRole("button", { name: "Retry", exact: true }),
        ).toHaveCount(0);
        await expect(workspace.locator("canvas, .pdf-text-layer")).toHaveCount(
          0,
        );
        await expect(
          workspace.getByRole("button", { name: "Log quote · Q" }),
        ).toHaveCount(0);
        await expect(
          workspace.getByRole("form", { name: "Log PDF quote" }),
        ).toHaveCount(0);
        const quote = workspace.getByRole("button", {
          name: "Previously saved passage",
        });
        await quote.click();
        await expect(quote).toHaveAttribute("aria-pressed", "true");
        await expect(
          workspace.getByRole("button", { name: "Edit selected quote" }),
        ).toBeEnabled();
        await expect(
          workspace.getByRole("button", { name: "Back to PDF" }),
        ).toHaveCount(0);
        expect(documentGets).toBe(opening);
        expect(quotePosts).toBe(0);
        await page
          .getByRole("button", { name: "← Sources", exact: true })
          .click();
      }
      return;
    }
    await page.getByRole("button", { name: "+ Add source" }).click();
    await page.getByRole("tab", { name: "PDF", exact: true }).click();
    await page.getByLabel("PDF file").setInputFiles({
      name: "Public record.pdf",
      mimeType: "application/pdf",
      buffer:
        readerCheck === "ocr" || readerCheck === "ocr-scan-only"
          ? ocrPdfFixture(readerCheck === "ocr-scan-only")
          : longReport
            ? longPdfFixture()
            : readerCheck === "keyboard" ||
                readerCheck === "review" ||
                readerCheck === "first-hit" ||
                readerCheck === "handles" ||
                readerCheck === "selection-edges"
              ? longPdfFixture(4, readerCheck === "review")
              : followup === "restricted"
                ? restrictedPdfFixture()
                : pdfFixture(
                    firstPdfLine,
                    false,
                    tallPageHeight,
                    followup,
                    undefined,
                    viewerCopy,
                  ),
    });
    await page.getByRole("button", { name: "Add source", exact: true }).click();
    // Adding stays on Sources (#1176); the new row is opened from the list.
    await page
      .getByRole("button", { name: "Public record.pdf", exact: true })
      .click();

    const page1 = workspace.getByRole("group", { name: "PDF page 1" });
    if (readerCheck === "ocr" || readerCheck === "ocr-scan-only") {
      const recognize = workspace.getByRole("button", {
        name:
          readerCheck === "ocr-scan-only"
            ? "Recognize text"
            : "Recognize text on PDF page 1",
        exact: true,
      });
      const find = workspace.getByRole("textbox", { name: "Find in this PDF" });
      await expect(recognize).toBeEnabled();
      await find.fill("Scanned evidence");
      await expect(
        workspace.getByText(
          readerCheck === "ocr-scan-only"
            ? "Not searched: 1 image-only page"
            : "Not searched: 2 image-only pages",
        ),
      ).toBeVisible();
      await recognize.click();
      await expect(
        workspace.getByText("Recognized text on page 1.", { exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        "Scanned",
      );
      await expect(
        workspace.getByText("Not searched: 1 image-only page"),
      ).toHaveCount(readerCheck === "ocr-scan-only" ? 0 : 1);
      await expect(workspace.locator(".pdf-find-count")).toHaveText("1 of 1");
      await expect(page1.locator(".pdf-find-active").first()).toBeVisible();
      await expect(page1.locator(".pdf-ocr-keyword").first()).toBeVisible();
      await expect(recognize).toHaveCount(0);
      await find.fill("");
      await workspace
        .getByRole("combobox", { name: "Zoom", exact: true })
        .selectOption("1.5");
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        "Scanned",
      );
      const first = page1.locator(".pdf-text-layer span").first();
      const second = page1.locator(".pdf-text-layer span").nth(1);
      await first.scrollIntoViewIfNeeded();
      const a = await first.boundingBox();
      const b = await second.boundingBox();
      if (!a || !b) throw new Error("Missing recognized word geometry");
      await page.mouse.move(a.x + 1, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width - 1, b.y + b.height / 2, {
        steps: 12,
      });
      await page.mouse.up();
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      await expect(form.locator("blockquote")).toHaveText("Scanned evidence");
      const note = "Retain this recognized passage while editing its citation.";
      if (readerCheck === "ocr-scan-only") {
        await form.getByRole("button", { name: "Add topics or note" }).click();
        await form
          .getByRole("textbox", { name: "Note", exact: true })
          .fill(note);
        await page
          .getByLabel("Publisher", { exact: true })
          .fill("Revised Press");
        await page.getByRole("button", { name: "Save citation" }).click();
        await expect(page.getByText("Citation saved.")).toBeVisible();
        await expect(form.locator("blockquote")).toHaveText("Scanned evidence");
        await expect(
          form.getByRole("textbox", { name: "Note", exact: true }),
        ).toHaveValue(note);
        await page
          .getByRole("button", { name: "← Sources", exact: true })
          .click();
        await expect(workspace).toHaveCount(0);
        await page
          .getByRole("button", { name: "Public record.pdf", exact: true })
          .click();
        await expect(form.locator("blockquote")).toHaveText("Scanned evidence");
        await expect(
          form.getByRole("textbox", { name: "Note", exact: true }),
        ).toHaveValue(note);
        await expect(
          form.getByRole("button", { name: "Clear", exact: true }),
        ).toBeEnabled();
        expect(quotePosts).toBe(0);
      }
      await form.getByRole("button", { name: "Log quote · Q" }).click();
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      expect(savedQuotes).toHaveLength(1);
      if (readerCheck === "ocr-scan-only") {
        expect(savedQuotes).toMatchObject([
          {
            notes: note,
            content: { text: "Scanned evidence", highlight: { page: 1 } },
          },
        ]);
      }
      expect(quotePosts).toBe(1);
      await expect(
        workspace
          .getByLabel("Saved PDF quotes")
          .getByRole("button", { name: /^Scanned evidence/ }),
      ).toBeVisible();
      await workspace.getByRole("button", { name: "Back to PDF" }).click();
      await workspace
        .getByLabel("Saved PDF quotes")
        .getByRole("button", { name: /^Scanned evidence/ })
        .click();
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      expect(quotePosts).toBe(1);
      await workspace.getByRole("button", { name: "Back to PDF" }).click();
      if (readerCheck === "ocr-scan-only") return;
      const number = workspace.getByRole("textbox", {
        name: /PDF page number/,
      });
      await number.fill("2");
      await number.press("Enter");
      const native = workspace.getByRole("group", { name: "PDF page 2" });
      await expect(native.locator(".pdf-text-layer span").first()).toHaveText(
        "Native evidence",
      );
      await expect(
        workspace.getByRole("button", { name: "Recognize text on PDF page 2" }),
      ).toHaveCount(0);
      await number.fill("3");
      await number.press("Enter");
      const blank = workspace.getByRole("button", {
        name: "Recognize text on PDF page 3",
      });
      await blank.click();
      await expect(
        workspace
          .getByRole("alert")
          .filter({ hasText: "Could not recognize text on page 3." }),
      ).toBeVisible({ timeout: 60_000 });
      await expect(blank).toBeEnabled();
      expect(quotePosts).toBe(1);
      return;
    }
    if (readerCheck === "citation") {
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        firstPdfLine,
      );
      const passage = `${firstPdfLine}\n${secondPdfLine}`;
      expect(await selectText(page1)).toBe(passage);
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      await expect(form.locator("blockquote")).toHaveJSProperty(
        "textContent",
        passage,
      );
      await form.getByRole("button", { name: "Add topics or note" }).click();
      const note = "Verify this passage before the edit.";
      const noteField = form.getByRole("textbox", {
        name: "Note",
        exact: true,
      });
      await noteField.fill(note);

      await page.getByLabel("Publisher", { exact: true }).fill("Revised Press");
      await page.getByRole("button", { name: "Save citation" }).click();
      await expect(page.getByText("Citation saved.")).toBeVisible();
      await expect(noteField).toHaveValue(note);
      await expect(form.locator("blockquote")).toHaveJSProperty(
        "textContent",
        passage,
      );
      await form.getByRole("button", { name: "Log quote · Q" }).click();
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      expect(savedQuotes).toMatchObject([
        { notes: note, content: { text: passage, highlight: { page: 1 } } },
      ]);
      return;
    }
    if (readerCheck === "first-hit") {
      // Counted from the retained PDF by the real server: "verdict" is on
      // page 3 only, and "Section 29" is at the foot of page 1.
      await expect(page1).toBeVisible();
      const row = page.locator("[data-srow]", { hasText: "Public record.pdf" });
      const opened = workspace.getByText("Opened first keyword hit.", {
        exact: true,
      });
      for (const { label, hits, pdfPage, words } of [
        { label: "verdict", hits: 1, pdfPage: 3, words: "Report page 3" },
        { label: "section 29", hits: 4, pdfPage: 1, words: "Section 29 " },
      ]) {
        await page
          .getByRole("button", { name: "← Sources", exact: true })
          .click();
        const clear = page.getByRole("button", { name: "Clear", exact: true });
        if (await clear.isVisible()) await clear.click();
        await page
          .locator(".source-keyword-chip")
          .filter({ hasText: label })
          .click({ timeout: 30_000 });
        await row
          .getByRole("button", { name: `Open first of ${hits} keyword hits` })
          .click();
        await expect(opened).toBeVisible();
        await expect(
          workspace
            .getByRole("group", { name: `PDF page ${pdfPage}`, exact: true })
            .locator(".pdf-text-layer span", { hasText: words }),
        ).toBeInViewport();
      }
      // Reading on past the hit's page, then finding a word back on it, goes
      // where the reader asked and not back to the hit.
      const reader = workspace.getByLabel("PDF page reader", { exact: true });
      await expect(async () => {
        await reader.evaluate((el) => el.scrollBy(0, 400));
        await expect(page1).toHaveCount(0, { timeout: 200 });
      }).toPass({ timeout: 15_000 });
      await workspace
        .getByRole("textbox", { name: "Find in this PDF" })
        .fill("Report page 1");
      const top = page1.locator(".pdf-text-layer span", {
        hasText: "Report page 1",
      });
      await expect(top).toBeInViewport();
      await page.waitForTimeout(500);
      await expect(top).toBeInViewport();
      // Opening by title is an ordinary opening.
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Public record.pdf", exact: true })
        .click();
      await expect(page1).toBeVisible();
      await expect(opened).toHaveCount(0);
      expect(quotePosts).toBe(0);
      return;
    }
    if (readerCheck === "selection-edges") {
      const reader = workspace.getByLabel("PDF page reader", { exact: true });
      const last = page1.locator(".pdf-text-layer span", {
        hasText: "Section 29 ",
      });
      const next = workspace
        .locator('[data-pdf-page="2"] .pdf-text-layer span')
        .first();
      await expect(next).toHaveText("Report page 2: finding");
      await last.click({ position: { x: 2, y: 6 } });
      const nativeSelection = () =>
        reader.evaluate(() => {
          const selection = window.getSelection()!;
          const pageNumber = (node: Node | null) =>
            node?.parentElement?.closest<HTMLElement>("[data-pdf-page]")
              ?.dataset.pdfPage;
          return {
            anchor: pageNumber(selection.anchorNode),
            focus: pageNumber(selection.focusNode),
            text: selection.toString(),
          };
        });
      for (let i = 0; i < 16; i++) {
        await page.keyboard.press("Shift+ArrowRight");
        const selected = await nativeSelection();
        expect(selected.focus).toMatch(/^[12]$/);
        expect(selected.text).not.toContain("PDF page");
        if (selected.text.includes("Report")) break;
      }
      expect(await nativeSelection()).toMatchObject({
        anchor: "1",
        focus: "2",
        text: /supporting details\.\s+Report/,
      });

      const zoom = workspace.getByRole("combobox", {
        name: "Zoom",
        exact: true,
      });
      await zoom.selectOption("2");
      await expect(page1).toHaveAttribute("data-pdf-ready", "true");
      const scrollTop = () => reader.evaluate((el) => el.scrollTop);
      const still = () =>
        reader.evaluate(async (el) => {
          const before = el.scrollTop;
          await new Promise<void>((resolve) => setTimeout(resolve, 120));
          return el.scrollTop - before;
        });
      const handle = workspace.locator(".pdf-selection-handle.end");
      const holdAtBottom = async () => {
        await last.dblclick({ position: { x: 25, y: 10 } });
        await expect(handle).toBeVisible();
        const knob = (await handle.boundingBox())!;
        const edge = await reader.evaluate(
          (el) =>
            Math.min(
              window.innerHeight,
              el.getBoundingClientRect().top + el.clientTop + el.clientHeight,
            ) - 4,
        );
        const words = (await next.boundingBox())!;
        await page.mouse.move(
          knob.x + knob.width / 2,
          knob.y + knob.height + 5,
        );
        await page.mouse.down();
        await page.mouse.move(words.x + 40, edge);
        return { x: words.x + 40, y: edge };
      };
      const edge = await holdAtBottom();
      const start = await scrollTop();
      await expect.poll(scrollTop).toBeGreaterThan(start + 50);
      await page.mouse.move(edge.x, edge.y - 40);
      expect(await still()).toBe(0);
      await page.mouse.move(edge.x, edge.y);
      await expect.poll(nativeSelection).toMatchObject({
        anchor: "1",
        focus: "2",
        text: /Report/,
      });
      await page.mouse.up();
      expect(await still()).toBe(0);
      expect(
        await reader.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      ).toBeGreaterThan(0);

      await holdAtBottom();
      const beforeEscape = await scrollTop();
      await expect.poll(scrollTop).toBeGreaterThan(beforeEscape + 50);
      await page.keyboard.press("Escape");
      expect(await still()).toBe(0);
      expect((await nativeSelection()).text).toBe("");
      await page.mouse.up();

      // Exercise native bidi layout in the rendered text layer with Hebrew.
      await zoom.selectOption("fit");
      await expect(page1).toHaveAttribute("data-pdf-ready", "true");
      const hebrew = page1.locator(".pdf-text-layer span", {
        hasText: "Section 4 ",
      });
      await hebrew.scrollIntoViewIfNeeded();
      await hebrew.evaluate((span) => {
        span.setAttribute("dir", "rtl");
        span.textContent = "אלף בית גמל";
      });
      const rtl = page1.locator(".pdf-text-layer span", {
        hasText: "אלף בית גמל",
      });
      const atOffset = (offset: number) =>
        rtl.evaluate((span, offset) => {
          const caret = document.createRange();
          caret.setStart(span.firstChild!, offset);
          caret.collapse(true);
          const box = caret.getBoundingClientRect();
          return { x: box.x, y: box.y + box.height / 2 };
        }, offset);
      const middle = await atOffset(5);
      await page.mouse.dblclick(middle.x, middle.y);
      expect((await nativeSelection()).text).toBe("בית");
      for (const [side, offset, text] of [
        ["start", 0, "אלף בית"],
        ["end", 11, "אלף בית גמל"],
      ] as const) {
        const active = workspace.locator(`.pdf-selection-handle.${side}`);
        await expect(active).toBeVisible();
        const knob = (await active.boundingBox())!;
        const target = await atOffset(offset);
        await page.mouse.move(
          knob.x + knob.width / 2,
          side === "start" ? knob.y - 5 : knob.y + knob.height + 5,
        );
        await page.mouse.down();
        await page.mouse.move(target.x + (side === "start" ? -1 : 1), target.y);
        await page.mouse.up();
        await expect
          .poll(async () => (await nativeSelection()).text)
          .toBe(text);
      }
      return;
    }
    if (readerCheck === "handles") {
      const rail = workspace.getByLabel("PDF quote rail");
      const excerpt = rail.locator("blockquote");
      const handles = workspace.locator(".pdf-selection-handle");
      const marks = page1.locator(".pdf-saved-mark");
      const line = (text: string) =>
        page1.locator(".pdf-text-layer span", { hasText: text }).first();
      const word = async (text: string, at: number) => {
        const box = (await line(text).boundingBox())!;
        return { x: box.x + box.width * at, y: box.y + box.height / 2 };
      };
      await expect(line("Section 4 ")).toBeVisible();
      await expect(
        workspace.locator('.pdf-page-caption[data-caption="PDF page 1"]'),
      ).toBeVisible();
      await expect(handles).toHaveCount(0);
      const select = async (from: string, to: string) => {
        const start = await word(from, 0.001);
        const end = await word(to, 0.999);
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(end.x, end.y, { steps: 5 });
        // They come once the pointer is released.
        await expect(
          workspace.locator(".pdf-selection-handle:visible"),
        ).toHaveCount(0);
        await page.mouse.up();
        await expect(handles).toHaveCount(2);
      };
      const drag = async (side: "start" | "end", to: string, at: number) => {
        const knob = (await handles
          .and(workspace.locator(`.${side}`))
          .boundingBox())!;
        // The knob sits just outside the words, above them or below.
        await page.mouse.move(
          knob.x + knob.width / 2,
          side === "start" ? knob.y - 5 : knob.y + knob.height + 5,
        );
        await page.mouse.down();
        const target = await word(to, at);
        await page.mouse.move(target.x, target.y, { steps: 5 });
        await page.mouse.up();
        await expect(handles).toHaveCount(2);
      };
      await select("Section 4 ", "Section 5 ");
      await expect(excerpt).toContainText(/^Section 4 [^]*details\.$/);
      await drag("end", "Section 7 ", 0.999);
      await expect(excerpt).toContainText(
        /^Section 4 [^]*Section 7 [^]*details\.$/,
      );
      await drag("start", "Section 6 ", 0.001);
      await expect(excerpt).toContainText(
        /^Section 6 [^]*Section 7 [^]*details\.$/,
      );
      // One end may pass the other, which stays where it is.
      await drag("end", "Section 3 ", 0.001);
      await expect(excerpt).toContainText(/^Section 3 [^]*Section 5 [^]*$/);
      await expect(excerpt).not.toContainText("Section 6");
      // Shift+click moves the end that moved last.
      const again = await word("Section 2 ", 0.001);
      await page.keyboard.down("Shift");
      await page.mouse.click(again.x, again.y);
      await page.keyboard.up("Shift");
      await expect(excerpt).toContainText(/^Section 2 [^]*Section 5 /);
      await page.keyboard.press("Escape");
      await expect(handles).toHaveCount(0);

      // A logged quote stays marked on its page while reading.
      await select("Section 4 ", "Section 5 ");
      await expect(marks).toHaveCount(0);
      await rail.getByRole("button", { name: "Log quote · Q" }).click();
      await expect.poll(() => savedQuotes.length).toBe(1);
      await workspace.getByRole("button", { name: "Back to PDF" }).click();
      await expect(marks).toHaveCount(2);
      const marked = (await marks.first().boundingBox())!;
      const words = (await line("Section 4 ").boundingBox())!;
      expect(Math.abs(marked.y - words.y)).toBeLessThan(3);
      expect(Math.abs(marked.x - words.x)).toBeLessThan(3);

      // A still needs no caption.
      await workspace
        .getByRole("group", { name: "Page tool" })
        .getByRole("button", { name: "Box a still" })
        .click();
      await workspace
        .getByRole("group", { name: "Draw a PDF still box" })
        .press("Enter");
      await workspace.getByRole("button", { name: "Save still" }).click();
      await expect(workspace.getByText("Still saved.")).toBeVisible();
      await page.waitForLoadState("networkidle");
      return;
    }
    if (readerCheck === "preparing") {
      const preparing = workspace.getByRole("region", {
        name: "Preparing PDF pages",
      });
      const bar = preparing.getByRole("progressbar");
      const row = page.locator("[data-srow]", { hasText: "Public record.pdf" });
      await expect(preparing).toContainText("0 of 3 pages ready");
      await expect(page1).toHaveCount(0);
      // Nothing to quote or cite yet, so neither is offered.
      await expect(workspace.getByLabel("PDF quote rail")).toHaveCount(0);
      const citation = page.locator(".research-citation");
      await expect(citation).toBeHidden();
      expect(await catalog.library.runPdfPreparationOnce(preparePdfPage)).toBe(
        true,
      );
      await expect(bar).toHaveAttribute("aria-valuenow", "1");
      // Leave and come back: the count is the server's, not this page's.
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      await expect(row).toContainText("Preparing pages… 1 of 3");
      await page
        .getByRole("button", { name: "Public record.pdf", exact: true })
        .click();
      await expect(preparing).toContainText("1 of 3 pages ready");
      // Page 2 fails; page 3 is still prepared.
      await catalog.library.runPdfPreparationOnce(() =>
        Promise.reject(new Error("Synthetic renderer failure")),
      );
      await catalog.library.runPdfPreparationOnce(preparePdfPage);
      await expect(preparing.getByRole("alert")).toContainText(
        "PDF page 2 couldn’t be prepared",
      );
      await expect(preparing).toContainText("The other 2 pages are ready.");
      await preparing
        .getByRole("button", { name: "Open without page 2" })
        .click();
      await expect(page1).toBeVisible();
      await expect(preparing).toHaveCount(0);
      await expect(citation).toBeVisible();
      const missing = workspace.locator('[data-pdf-page="2"]');
      await expect(missing).toContainText("This page couldn’t be prepared");
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      await expect(row).toContainText("Ready · 1 page unavailable");
      await page
        .getByRole("button", { name: "Public record.pdf", exact: true })
        .click();
      await missing.getByRole("button", { name: "Try again" }).click();
      await expect(preparing).toContainText("2 of 3 pages ready");
      await catalog.library.runPdfPreparationOnce(preparePdfPage);
      await expect(
        workspace
          .getByRole("group", { name: "PDF page 2" })
          .locator(".pdf-text-layer span")
          .first(),
      ).toHaveText("Rotated finding.");
      return;
    }
    if (longReport) {
      const progress = workspace.getByRole("status").filter({
        hasText:
          /Searching PDF… (?:[0-9]|[1-9][0-9]|[12][0-9]{2}) of 300 pages/,
      });
      const find = workspace.getByRole("textbox", { name: "Find in this PDF" });
      const pageNumber = workspace.getByRole("textbox", {
        name: "PDF page number, 1 to 300",
      });
      const next = workspace.getByRole("button", { name: "Next page" });
      await expect(progress).toBeVisible({ timeout: 30_000 });
      const start = Date.now();
      await expect(pageNumber).toHaveValue("1");
      await next.click();
      await expect(pageNumber).toHaveValue("2");
      await expect(
        workspace
          .getByRole("group", { name: "PDF page 2" })
          .locator(".pdf-text-layer span")
          .first(),
      ).toHaveText("Report page 2: finding");
      await expect(progress).toBeVisible();
      const turned = Date.now();
      await find.fill("finding");
      await find.fill("");
      await find.pressSequentially("verdict");
      await expect(find).toHaveValue("verdict");
      await expect(progress).toBeVisible();
      await expect(
        workspace.getByRole("button", { name: "Next match" }),
      ).toBeDisabled();
      const typed = Date.now();
      // Only the final query may publish a result and move to its first match.
      await expect(workspace.getByText("1 of 90", { exact: true })).toBeVisible(
        { timeout: 30_000 },
      );
      await expect(pageNumber).toHaveValue("3");
      await expect(
        workspace.getByRole("button", {
          name: "finding, 270 mentions. Jump to next",
        }),
      ).toBeEnabled({ timeout: 30_000 });
      await expect(
        workspace.getByRole("button", {
          name: "verdict, 90 mentions. Jump to next",
        }),
      ).toBeEnabled();
      await expect(
        workspace
          .locator(".pdf-keyword-row > .pdf-keyword-note")
          .filter({ hasText: "+28 no hits" }),
      ).toBeVisible();
      await expect(
        workspace
          .locator(".pdf-keyword-row > .pdf-keyword-note")
          .filter({ hasText: "30 pages not searched" }),
      ).toBeVisible();
      await expect(progress).toHaveCount(0);
      console.log(
        `300-page PDF: rendered next page in ${turned - start}ms; typed final query by ${typed - start}ms; completed Find and keywords by ${Date.now() - start}ms (from first visible indexing status).`,
      );
      await workspace.getByRole("button", { name: "Previous match" }).click();
      await expect(
        workspace.getByText("90 of 90", { exact: true }),
      ).toBeVisible();
      await expect(pageNumber).toHaveValue("297");
      expect(quotePosts).toBe(0);
      return;
    }
    if (readerCheck === "keyboard") {
      const reader = workspace.getByLabel("PDF page reader");
      const firstLine = page1.locator(".pdf-text-layer span").first();
      await expect(firstLine).toHaveText("Report page 1: finding", {
        timeout: 30_000,
      });
      // Real keys only: no scripted focus, scroll position or caret.
      const tabToReader = async () => {
        await page.getByRole("combobox", { name: "Zoom", exact: true }).focus();
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press("Tab");
          if (await reader.evaluate((el) => el === document.activeElement))
            return;
        }
        throw new Error("Tab never reached the PDF page.");
      };
      const scrollDown = async () => {
        for (let i = 0; i < 8; i++) {
          const before = await reader.evaluate((el) => el.scrollTop);
          await page.keyboard.press("ArrowDown");
          await expect
            .poll(() => reader.evaluate((el) => el.scrollTop))
            .toBeGreaterThan(before);
        }
        // Wait for any smooth native scrolling to come to rest.
        let last = -1;
        await expect
          .poll(async () => {
            const now = await reader.evaluate((el) => el.scrollTop);
            const still = now === last;
            last = now;
            return still;
          })
          .toBe(true);
        return last;
      };
      // Which line is first is read before the key press: the reveal margin may
      // then uncover the line above it.
      const selectsFirstInView = async () => {
        const before = await reader.evaluate((element) => {
          const pane = element.getBoundingClientRect();
          const line = [
            ...element.querySelectorAll(".pdf-text-layer span"),
          ].find((span) => {
            // The first letter's own box: the line's can start a little lower.
            const letter = document.createRange();
            letter.setStart(span.firstChild!, 0);
            letter.setEnd(span.firstChild!, 1);
            const box = letter.getBoundingClientRect();
            return (
              box.top >= pane.top &&
              box.bottom <= pane.top + element.clientHeight
            );
          });
          return { line: line?.textContent, scrollTop: element.scrollTop };
        });
        expect(before.line).toMatch(/^Section \d+ records/);
        await page.keyboard.press("Shift+ArrowRight");
        const after = await reader.evaluate((element) => {
          const selection = window.getSelection()!;
          const pane = element.getBoundingClientRect();
          const start = document.createRange();
          start.setStart(selection.anchorNode!, selection.anchorOffset);
          start.collapse(true);
          const rect = start.getBoundingClientRect();
          return {
            text: selection.toString().trim(),
            line: selection.anchorNode!.textContent,
            inView:
              rect.height > 0 &&
              rect.top >= pane.top &&
              rect.bottom <= pane.top + element.clientHeight,
            scrollTop: element.scrollTop,
          };
        });
        expect(after).toMatchObject({
          text: "Section",
          line: before.line,
          inView: true,
        });
        // Only the small reveal margin may move the pane.
        expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThan(25);
      };
      await tabToReader();
      await scrollDown();
      await expect(firstLine).not.toBeInViewport();
      await selectsFirstInView();
      // The passage found by keyboard is the one offered for logging.
      await expect(page1.locator(".pdf-highlight")).toHaveCount(1);
      await expect(
        workspace.getByRole("button", { name: "Log quote · Q" }),
      ).toBeEnabled();

      // The next page starts afresh too.
      await page.keyboard.press("PageDown");
      const page2 = workspace.getByRole("group", { name: "PDF page 2" });
      await expect(page2.locator(".pdf-text-layer span").first()).toHaveText(
        "Report page 2: finding",
      );
      await expect(page2).toBeVisible();
      await scrollDown();
      await selectsFirstInView();

      // Resizing the window draws the page again, which removes the selected
      // text and leaves a bare caret on the layer. That is not a selection to
      // continue from.
      const width = await page2.evaluate((el) => el.clientWidth);
      await page.setViewportSize({ width: 1180, height: 720 });
      await expect
        .poll(() => page2.evaluate((el) => el.clientWidth))
        .not.toBe(width);
      await expect(page2).toBeVisible();
      await reader.evaluate((el) => (el.scrollTop = 0));
      await scrollDown();
      await selectsFirstInView();

      // Zoomed in, the start is also in view from side to side.
      await page
        .getByRole("combobox", { name: "Zoom", exact: true })
        .selectOption("2");
      await expect(page2).toBeVisible();
      await tabToReader();
      for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
      const scrolled = await scrollDown();
      const left = await reader.evaluate((el) => el.scrollLeft);
      expect(left).toBeGreaterThan(0);
      await page.keyboard.press("Shift+ArrowRight");
      const sideways = await reader.evaluate((element) => {
        const selection = window.getSelection()!;
        const start = document.createRange();
        start.setStart(selection.anchorNode!, selection.anchorOffset);
        start.collapse(true);
        const rect = start.getBoundingClientRect();
        const pane = element.getBoundingClientRect();
        return {
          text: selection.toString().trim(),
          inView:
            rect.left >= pane.left &&
            rect.left <= pane.left + element.clientWidth &&
            rect.top >= pane.top &&
            rect.bottom <= pane.top + element.clientHeight,
          top: element.scrollTop,
        };
      });
      expect(sideways.text).toMatch(/^\w+$/);
      expect(sideways.inView).toBe(true);
      expect(Math.abs(sideways.top - scrolled)).toBeLessThanOrEqual(24);
      expect(quotePosts).toBe(0);
      return;
    }
    if (readerCheck === "review") {
      const reader = workspace.getByLabel("PDF page reader");
      const zoomBox = workspace.getByRole("combobox", {
        name: "Zoom",
        exact: true,
      });
      const tabToReader = async () => {
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press("Tab");
          if (await reader.evaluate((el) => el === document.activeElement))
            return;
        }
        throw new Error("Tab never reached the PDF page.");
      };
      const selected = () =>
        page.evaluate(() => {
          const selection = window.getSelection()!;
          return {
            text: selection.toString().trim(),
            line: selection.anchorNode?.textContent,
          };
        });

      // A keyboard selection starts at the Find hit, below the first line in view.
      const find = workspace.getByRole("textbox", { name: "Find in this PDF" });
      await find.click();
      await page.keyboard.type("section 20 rec");
      await expect(workspace.getByText("1 of 4", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      // Typing keeps its own caret while the page moves to the hit.
      await page.keyboard.type("ords");
      await expect(find).toHaveValue("section 20 records");
      await expect(page1.locator(".pdf-find-active")).toBeInViewport();
      await tabToReader();
      await page.keyboard.press("Shift+ArrowRight");
      expect(await selected()).toEqual({
        text: "Section",
        line: expect.stringMatching(/^Section 20 records/),
      });
      // With the hit scrolled out of view, it starts at what is in view.
      await find.click();
      await find.press("Enter");
      const page2 = workspace.getByRole("group", { name: "PDF page 2" });
      await expect(page2.locator(".pdf-find-active")).toBeInViewport();
      await tabToReader();
      await page.keyboard.press("Home");
      await expect.poll(() => reader.evaluate((el) => el.scrollTop)).toBe(0);
      await page.keyboard.press("Shift+ArrowRight");
      expect((await selected()).line).toBe("Report page 2: finding");

      // A keyword's other phrases count under the keyword itself. A phrase set
      // to one language does not, as a PDF records none.
      await workspace
        .getByRole("button", {
          name: "coastal flooding, 4 mentions. Jump to next",
        })
        .click();
      const second = workspace.getByRole("button", {
        name: "coastal flooding, mention 1 of 4 mentions. Jump to next",
      });
      await expect(second).toBeVisible();
      await expect(page1).toBeVisible();
      await second.click();
      await expect(page2).toBeVisible();
      await expect(
        workspace.getByRole("button", {
          name: "coastal flooding, mention 2 of 4 mentions. Jump to next",
        }),
      ).toBeVisible();
      await expect(
        workspace.getByRole("button", {
          name: /^(report page|supporting details),/,
        }),
      ).toHaveCount(0);

      // Bold adds to the ink of light words as well as dark ones, and leaves
      // the colour behind them alone.
      const storm = workspace.getByRole("button", { name: /^storm surge, 1/ });
      await storm.click();
      const banner = page2.locator("span", { hasText: "Storm surge" });
      await expect(banner).toBeInViewport();
      await expect(page2.locator(".pdf-search-flash")).toHaveCSS(
        "opacity",
        "0",
      );
      const ink = page2.locator(".pdf-search-ink");
      await expect(ink.locator("canvas")).not.toHaveCount(0);
      /** What the bold changes in each word's own part of the page picture. */
      const changes = async (phrase: string) => {
        const line = page2.locator("span", { hasText: phrase });
        await line.scrollIntoViewIfNeeded();
        const clip = (await line.boundingBox())!;
        const words = await line.evaluate((element) => {
          const node = element.firstChild!;
          const left = element.getBoundingClientRect().left;
          return [...node.textContent!.matchAll(/\S+/g)].map((word) => {
            const range = document.createRange();
            range.setStart(node, word.index);
            range.setEnd(node, word.index + word[0].length);
            const rect = range.getBoundingClientRect();
            return [rect.left - left, rect.right - left] as const;
          });
        });
        await ink.evaluate((el) => (el.style.display = "none"));
        const plain = await page.screenshot({ clip });
        await ink.evaluate((el) => (el.style.display = ""));
        const bold = await page.screenshot({ clip });
        return page.evaluate(
          async ({ pictures, words }) => {
            const [before, after] = await Promise.all(
              pictures.map(async (source) => {
                const image = new Image();
                image.src = `data:image/png;base64,${source}`;
                await image.decode();
                const canvas = document.createElement("canvas");
                canvas.width = image.width;
                canvas.height = image.height;
                const context = canvas.getContext("2d")!;
                context.drawImage(image, 0, 0);
                return context.getImageData(0, 0, image.width, image.height);
              }),
            );
            return {
              corner: [
                [...before!.data.slice(0, 3)],
                [...after!.data.slice(0, 3)],
              ],
              words: words.map(([from, to]) => {
                const word = {
                  lighter: 0,
                  darker: 0,
                  first: 0,
                  firstLighter: 0,
                };
                for (let i = 0; i < before!.data.length; i += 4) {
                  const x = (i / 4) % before!.width;
                  if (x < from || x > to) continue;
                  const change = after!.data[i]! - before!.data[i]!;
                  if (change > 0) word.lighter++;
                  if (change < 0) word.darker++;
                  // The first letter alone, about a third of the line's height.
                  if (x < from + before!.height / 3) {
                    word.first += change;
                    if (change > 0) word.firstLighter++;
                  }
                }
                return word;
              }),
            };
          },
          {
            pictures: [plain.toString("base64"), bold.toString("base64")],
            words,
          },
        );
      };
      const banked = await changes("Storm surge");
      expect(banked.corner[1]).toEqual(banked.corner[0]);
      for (const word of banked.words) {
        expect(word.darker).toBe(0);
        expect(word.lighter).toBeGreaterThan(50);
        expect(word.first).toBeGreaterThan(100);
      }
      for (const phrase of ["Tidal flood", "Infrastructure policy"]) {
        const found = await changes(phrase);
        expect(found.corner[1]).toEqual(found.corner[0]);
        for (const word of found.words) {
          expect(word.lighter).toBe(0);
          expect(word.darker).toBeGreaterThan(50);
        }
        expect(found.words[0]!.first).toBeLessThan(-100);
        if (phrase === "Infrastructure policy") {
          // Where the gray stops, "p" is left as the PDF drew it: no pixel of
          // it is ever lighter.
          expect(found.words[1]!.firstLighter).toBe(0);
        } else {
          expect(found.words[1]!.first).toBeLessThan(-100);
        }
      }

      // A role without a name is shown in the Library.
      await tabToReader();
      await page.keyboard.press("Shift+ArrowRight");
      expect((await selected()).text).toBe("Storm");
      await workspace.getByLabel("Role or title").fill("Committee chair");
      await workspace.getByRole("button", { name: "Log quote · Q" }).click();
      const picture = workspace.getByRole("img", {
        name: "Saved picture of PDF page 2",
      });
      await expect(picture).toBeVisible();

      // Zooming from a logged quote stays on that quote's page.
      await workspace.getByRole("button", { name: "Back to PDF" }).click();
      const number = workspace.getByRole("textbox", {
        name: /PDF page number/,
      });
      await number.fill("1");
      await number.press("Enter");
      await expect(page1).toBeVisible();
      const quotes = workspace.getByLabel("Saved PDF quotes");
      await quotes.getByRole("button", { name: /^Storm/ }).click();
      await expect(picture).toBeVisible();
      await expect(number).toHaveValue("2");
      await zoomBox.selectOption("1.5");
      await expect(page2).toBeVisible();
      await expect(number).toHaveValue("2");

      await quotes.getByRole("button", { name: /^Storm/ }).click();
      await workspace.getByRole("button", { name: "View in Library" }).click();
      const library = page.getByRole("region", { name: "Research library" });
      await expect(
        library.getByRole("option").filter({ hasText: "Committee chair" }),
      ).toHaveCount(1);
      await expect(
        library.locator('section[aria-label="Library item detail"]'),
      ).toContainText("Committee chair");
      const passage = library.getByRole("region", {
        name: "PDF passage picture",
      });
      await expect(
        passage.getByRole("img", { name: "Saved picture of PDF page 2" }),
      ).toBeVisible();
      await expect(passage.locator(".pdf-highlight")).not.toHaveCount(0);
      const larger = passage.getByRole("button", { name: "View larger" });
      await larger.click();
      const dialog = page.getByRole("dialog", {
        name: "p. 2 · as the quote background",
      });
      await expect(dialog.getByRole("img")).toBeVisible();
      // The citation and Close are above the page, and nothing is cut off.
      const close = dialog.getByRole("button", { name: "Close" });
      await expect(close).toBeFocused();
      for (const size of [
        { width: 1280, height: 800 },
        { width: 1024, height: 768 },
      ]) {
        await page.setViewportSize(size);
        const picture = (await dialog.getByRole("img").boundingBox())!;
        for (const above of [dialog.getByRole("heading"), close]) {
          const box = (await above.boundingBox())!;
          expect(box.y + box.height).toBeLessThanOrEqual(picture.y);
        }
        await expect(dialog).toBeInViewport({ ratio: 1 });
        expect(
          await dialog.evaluate((el) => el.scrollHeight - el.clientHeight),
        ).toBe(0);
      }
      await expect(dialog.locator(".pdf-highlight")).not.toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(larger).toBeFocused();
      await page.setViewportSize({ width: 1024, height: 768 });
      await library
        .getByRole("button", { name: "Open source at p. 2" })
        .click();
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 2" }),
      ).toBeVisible();
      // The words are at the foot of the page, below the window's edge.
      await expect(
        workspace.locator(".pdf-saved-page .pdf-highlight").first(),
      ).toBeInViewport({ ratio: 1 });
      // The quote is kept, and opens at its words after a reload too.
      await page.reload();
      await page
        .getByLabel("Development session credential")
        .fill(authorization);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      await page.getByLabel("Target project").selectOption(research);
      await page
        .getByRole("navigation", { name: "Research", exact: true })
        .getByRole("button", { name: /^Library/ })
        .click();
      await library.getByRole("option").filter({ hasText: "Storm" }).click();
      await library
        .getByRole("button", { name: "Open source at p. 2" })
        .click();
      await expect(
        workspace.locator(".pdf-saved-page .pdf-highlight").first(),
      ).toBeInViewport({ ratio: 1 });
      return;
    }
    await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
      firstPdfLine,
      { timeout: 30_000 },
    );
    if (readerCheck === "cross-page") {
      const second = workspace.getByRole("group", { name: "PDF page 2" });
      await expect(second.locator(".pdf-text-layer span").first()).toHaveText(
        "Rotated finding.",
      );
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      const log = form.getByRole("button", { name: "Log quote · Q" });
      const confirm = workspace.getByRole("alertdialog", {
        name: "This selection runs onto page 2",
      });
      const scroll = workspace.getByLabel("PDF page reader");
      await scroll.focus();
      await selectAcrossPdfPages(workspace, false);
      await expect(log).toBeEnabled();
      await page.keyboard.press("q");
      await expect(confirm).toContainText(secondPdfLine);
      await expect(
        confirm.getByRole("button", { name: "Log the page 1 part" }),
      ).toBeFocused();
      expect(quotePosts).toBe(0);
      await page.keyboard.press("Escape");
      await expect(confirm).toHaveCount(0);
      expect(await page.evaluate(() => getSelection()?.toString())).toContain(
        "Rotated",
      );
      // Reverse endpoints retain the same earlier-page part.
      await selectAcrossPdfPages(workspace, true);
      await log.click();
      await expect(confirm).toContainText(secondPdfLine);
      expect(quotePosts).toBe(0);
      await selectText(second);
      await expect(confirm).toHaveCount(0);
      expect(quotePosts).toBe(0);
      await selectAcrossPdfPages(workspace, true);
      await page.evaluate(() =>
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (text: string) =>
              sessionStorage.setItem("fixture-pdf-copy", text),
          },
        }),
      );
      await scroll.focus();
      await selectAcrossPdfPages(workspace, true);
      await page.keyboard.press("ControlOrMeta+c");
      await expect(
        confirm.getByRole("button", { name: "Copy the page 1 part" }),
      ).toBeVisible();
      expect(
        await page.evaluate(() => sessionStorage.getItem("fixture-pdf-copy")),
      ).toBeNull();
      await confirm.getByRole("button", { name: "Change selection" }).click();
      await expect(confirm).toHaveCount(0);
      await page.keyboard.press("q");
      await expect(confirm).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      expect(quotePosts).toBe(1);
      expect(savedQuotes).toMatchObject([
        { content: { text: secondPdfLine, highlight: { page: 1 } } },
      ]);
      await workspace.getByRole("button", { name: "Back to PDF" }).click();
      const strip = workspace.getByRole("slider", { name: "PDF page strip" });
      await expect(strip.locator('[title="Page 1 · quotes"]')).toBeVisible();
      await strip.focus();
      await strip.press("End");
      await expect(
        workspace.getByRole("textbox", { name: /PDF page number/ }),
      ).toHaveValue("3");
      await expect(
        strip.locator('[title="Page 3 · image-only"]'),
      ).toBeVisible();
      return;
    }
    if (viewerCopy) {
      await expect(
        workspace.getByText("Page —", { exact: true }),
      ).toBeVisible();
      await expect(workspace.getByLabel("Quoted person")).toBeEnabled();
      await expect(workspace.getByLabel("Role or title")).toBeEnabled();
      await expect(
        workspace.getByRole("button", { name: "Add topics or note" }),
      ).toBeEnabled();
      await expect(
        workspace.getByRole("button", { name: "Clear", exact: true }),
      ).toBeDisabled();
      for (const label of ["finding", "absent"]) {
        const keyword = await cloud.inject({
          method: "POST",
          url: `/api/projects/${research}/keywords`,
          headers,
          payload: { label, idempotencyKey: randomUUID() },
        });
        expect(keyword.statusCode, keyword.body).toBe(201);
      }
      const viewerAuthorization = `Bearer ${randomUUID()}|fixture:pdf-viewer`;
      const viewerHeaders = { authorization: viewerAuthorization };
      const handle = "pdf_viewer_" + randomUUID().slice(0, 8);
      const registered = await cloud.inject({
        method: "POST",
        url: "/api/session/register",
        headers: viewerHeaders,
        payload: { displayName: "PDF Viewer", handle },
      });
      expect(registered.statusCode, registered.body).toBe(200);
      const invited = await cloud.inject({
        method: "POST",
        url: `/api/projects/${research}/invitations`,
        headers,
        payload: { handle, role: "viewer", idempotencyKey: randomUUID() },
      });
      expect(invited.statusCode, invited.body).toBe(201);
      const invitation = invited.json<{ id: string; version: number }>();
      const accepted = await cloud.inject({
        method: "PATCH",
        url: `/api/project-invitations/${invitation.id}`,
        headers: viewerHeaders,
        payload: {
          decision: "accept",
          expectedVersion: invitation.version,
          idempotencyKey: randomUUID(),
        },
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const viewer = await page.context().newPage();
      try {
        await viewer.goto("/");
        await viewer
          .getByLabel("Development session credential")
          .fill(viewerAuthorization);
        await viewer
          .getByRole("button", { name: "Connect", exact: true })
          .click();
        await viewer.getByLabel("Target project").selectOption(research);
        await viewer
          .getByRole("button", { name: "Public record.pdf", exact: true })
          .click();
        const reader = viewer.getByLabel("PDF workspace");
        const keyword = reader.getByRole("button", {
          name: "finding, 3 mentions. Jump to next",
        });
        await expect(keyword).toBeEnabled({ timeout: 30_000 });
        await expect(
          reader
            .getByRole("group", { name: "PDF page 1" })
            .locator(".pdf-search-ink > canvas"),
        ).toHaveCount(1);
        await expect(
          reader.locator(
            ".pdf-search-ink .pdf-text-layer, .pdf-search-ink span",
          ),
        ).toHaveCount(0);
        await expect(
          reader
            .locator(".pdf-keyword-row > .pdf-keyword-note")
            .filter({ hasText: "+1 no hits" }),
        ).toBeVisible();
        await expect(
          reader
            .locator(".pdf-keyword-row > .pdf-keyword-note")
            .filter({ hasText: "1 page not searched" }),
        ).toBeVisible();
        await keyword.click();
        await expect(
          reader.getByRole("button", {
            name: "finding, mention 1 of 3 mentions. Jump to next",
          }),
        ).toBeVisible();
        await reader
          .getByRole("button", {
            name: "finding, mention 1 of 3 mentions. Jump to next",
          })
          .click();
        await expect(
          reader.getByRole("button", {
            name: "finding, mention 2 of 3 mentions. Jump to next",
          }),
        ).toBeVisible();
        const find = reader.getByRole("textbox", { name: "Find in this PDF" });
        await find.fill("finding");
        await expect(reader.getByText("1 of 3", { exact: true })).toBeVisible({
          timeout: 30_000,
        });
        await expect(reader.locator(".pdf-find-active")).toHaveCount(1);
        await expect(
          reader
            .getByRole("group", { name: "PDF page 1" })
            .locator(".pdf-find-match"),
        ).toHaveCount(1);
        await expect(
          reader.getByText("Not searched: 1 image-only page"),
        ).toBeVisible();
        // Find must remain visible beyond the keyword flash duration.
        await viewer.waitForTimeout(1600);
        await expect(reader.locator(".pdf-find-active")).toBeVisible();
        await expect(reader.locator(".pdf-find-active")).toHaveCSS(
          "opacity",
          "1",
        );
        await reader.getByRole("button", { name: "Previous match" }).click();
        await expect(reader.getByText("3 of 3", { exact: true })).toBeVisible();
        const rotated = reader.getByRole("group", { name: "PDF page 2" });
        await expect(
          rotated.locator(".pdf-text-layer span").first(),
        ).toHaveText("Rotated finding.");
        await reader.getByLabel("PDF page reader").focus();
        expect(await selectText(rotated)).toBe("Rotated finding.");
        await expect(
          reader.getByRole("button", { name: "Copy with citation" }),
        ).toBeEnabled();
        await expect(
          reader.getByRole("button", { name: "Log quote · Q" }),
        ).toHaveCount(0);
        await expect(
          reader.getByRole("form", { name: "Log PDF quote" }),
        ).toHaveCount(0);
        await viewer.keyboard.press("q");
        expect(quotePosts).toBe(0);
        await viewer.evaluate(() =>
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              writeText: async (text: string) =>
                sessionStorage.setItem("fixture-pdf-copy", text),
            },
          }),
        );
        await reader
          .getByRole("button", { name: "Copy with citation" })
          .click();
        await expect(
          reader.getByText("Copied with citation.", { exact: true }),
        ).toBeVisible();
        expect(
          await viewer.evaluate(() =>
            sessionStorage.getItem("fixture-pdf-copy"),
          ),
        ).toBe("Rotated finding.\n\n— Public record.pdf, p. v (PDF page 2)");
        expect(quotePosts).toBe(0);
        const first = reader.getByRole("group", { name: "PDF page 1" });
        const pageBox = reader.getByRole("textbox", {
          name: /PDF page number/,
        });
        await pageBox.fill("1");
        await pageBox.press("Enter");
        await expect(first.locator(".pdf-text-layer span").last()).toHaveText(
          secondPdfLine,
        );
        await expect(
          rotated.locator(".pdf-text-layer span").first(),
        ).toHaveText("Rotated finding.");
        await reader.getByLabel("PDF page reader").focus();
        await selectAcrossPdfPages(reader, true);
        await reader
          .getByRole("button", { name: "Copy with citation" })
          .click();
        const confirm = reader.getByRole("alertdialog", {
          name: "This selection runs onto page 2",
        });
        await expect(confirm).toContainText(secondPdfLine);
        await viewer.keyboard.press("Escape");
        await expect(confirm).toHaveCount(0);
        await expect(
          reader.getByRole("button", { name: "Copy with citation" }),
        ).toBeEnabled();
        await reader
          .getByRole("button", { name: "Copy with citation" })
          .click();
        await confirm
          .getByRole("button", { name: "Copy the page 1 part" })
          .click();
        await expect
          .poll(() =>
            viewer.evaluate(() => sessionStorage.getItem("fixture-pdf-copy")),
          )
          .toBe(secondPdfLine + "\n\n— Public record.pdf, p. iv (PDF page 1)");
        expect(quotePosts).toBe(0);
      } finally {
        await viewer.close();
      }
      return;
    }
    if (followup === "restricted") {
      const openPage = async (number: string) => {
        const box = workspace.getByRole("textbox", {
          name: "PDF page number, 1 to 3",
        });
        await box.fill(number);
        await box.press("Enter");
      };
      const sources = async () => {
        const result = await cloud.inject({
          url: `/api/projects/${research}/sources`,
          headers,
        });
        expect(result.statusCode, result.body).toBe(200);
        return result.json<unknown[]>();
      };
      expect(await sources()).toMatchObject([
        { kind: "pdf", details: { pageCount: 3 } },
      ]);
      await expect(page1.locator(".pdf-text-layer span").last()).toHaveText(
        secondPdfLine,
      );
      expect(await selectText(page1)).toBe(`${firstPdfLine}\n${secondPdfLine}`);
      await expect(
        workspace.getByRole("button", { name: "Log quote · Q" }),
      ).toBeEnabled();
      await workspace.getByRole("button", { name: "Next page" }).click();
      await expect(
        workspace
          .getByRole("group", { name: "PDF page 2" })
          .locator(".pdf-text-layer span")
          .first(),
      ).toHaveText("Rotated finding.");
      await openPage("3");
      await expect(workspace.getByText("Image-only page.")).toBeVisible();
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      // A new browser document must read the retained encrypted file, not the
      // upload buffer or the previous viewer's in-memory PDF.js document.
      await page.reload();
      await page
        .getByLabel("Development session credential")
        .fill(authorization);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      await page.getByLabel("Target project").selectOption(research);
      await page
        .getByRole("button", { name: "Public record.pdf", exact: true })
        .click();
      await openPage("1");
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        firstPdfLine,
      );
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      await page.getByRole("button", { name: "+ Add source" }).click();
      await page.getByRole("tab", { name: "PDF", exact: true }).click();
      const uploadFile = async (name: string, buffer: Buffer) => {
        await page
          .getByLabel("PDF file")
          .setInputFiles({ name, mimeType: "application/pdf", buffer });
        await page
          .getByRole("button", { name: "Add source", exact: true })
          .click();
      };
      await uploadFile(
        "Password required.pdf",
        restrictedPdfFixture("user-password"),
      );
      const refusal = page.getByRole("alert").filter({
        hasText: "This PDF is password-protected",
      });
      await expect(refusal).toContainText(
        "Remove the password and add it again.",
      );
      await expect(refusal).toHaveCSS("border-top-color", "rgb(201, 138, 138)");
      // The way out is on the card, under what is wrong.
      await refusal
        .getByRole("button", { name: "Choose another file" })
        .click();
      await expect(page.getByLabel("PDF file")).toBeFocused();
      expect(await sources()).toHaveLength(1);
      await uploadFile(
        "Oversized scan.pdf",
        scannedPdfFixture(600, { leadingBlank: true }),
      );
      await expect(
        page.getByRole("alert").filter({
          hasText: /Page 2 contains an image resource that is too large/,
        }),
      ).toBeVisible();
      expect(await sources()).toHaveLength(1);
      await uploadFile("Ordinary scan.pdf", scannedPdfFixture(300));
      await page
        .getByRole("button", { name: "Ordinary scan.pdf", exact: true })
        .click();
      await expect(
        workspace.getByRole("group", { name: "PDF page 1" }),
      ).toBeVisible();
      expect(await sources()).toHaveLength(2);
      await workspace
        .getByRole("group", { name: "Page tool" })
        .getByRole("button", { name: "Box a still" })
        .click();
      const overlay = workspace.getByRole("group", {
        name: "Draw a PDF still box",
      });
      await expect(overlay).toBeFocused();
      await overlay.press("Enter");
      await overlay.press("ArrowRight");
      await overlay.press("Shift+ArrowDown");
      await expect(
        workspace.getByRole("img", { name: "Selected still preview" }),
      ).toBeVisible();
      await overlay.press("Enter");
      await workspace
        .getByLabel("Caption", { exact: true })
        .fill("A scan crop");
      await workspace
        .getByLabel("Credit", { exact: true })
        .fill("Fixture archive");
      await workspace.getByRole("button", { name: "Save still" }).click();
      await expect(workspace.getByText("Still saved.")).toBeVisible();
      await workspace
        .getByRole("group", { name: "Page tool" })
        .getByRole("button", { name: "Box a still" })
        .click();
      await overlay.click({ position: { x: 20, y: 20 } });
      await overlay.click({ position: { x: 80, y: 80 } });
      await expect(
        workspace.getByRole("img", { name: "Selected still preview" }),
      ).toBeVisible();
      await overlay.press("Escape");
      await expect(overlay).toHaveCount(0);
      await workspace
        .getByRole("button", { name: "Type a quote", exact: true })
        .click();
      await workspace
        .getByLabel("Quote", { exact: true })
        .fill("Words typed from the scan.");
      await workspace
        .getByRole("button", { name: "Log quote", exact: true })
        .click();
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      await expect(
        workspace.locator(".pdf-saved-page .pdf-highlight"),
      ).toHaveCount(0);

      // At 150% the page is far taller than the window. The box can still be
      // taken to its foot, and Page Up and Page Down look around without
      // moving it.
      await workspace.getByRole("button", { name: "Back to PDF" }).click();
      await page
        .getByRole("combobox", { name: "Zoom", exact: true })
        .selectOption("1.5");
      await expect(page1).toBeVisible();
      await workspace
        .getByRole("group", { name: "Page tool" })
        .getByRole("button", { name: "Box a still" })
        .click();
      await overlay.press("Enter");
      const reader = workspace.getByLabel("PDF page reader");
      const outline = overlay.locator(".pdf-box-outline");
      const footInView = () =>
        outline.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const pane = element
            .closest(".pdf-reader-window")!
            .getBoundingClientRect();
          return (
            box.bottom > pane.top &&
            box.bottom <= Math.min(pane.bottom, window.innerHeight) + 1
          );
        });
      for (let i = 0; i < 26; i++) await overlay.press("ArrowDown");
      await expect(outline).toHaveAttribute("style", /top: 50%/);
      await expect.poll(footInView).toBe(true);
      const placed = await outline.getAttribute("style");
      const before = await reader.evaluate((element) => element.scrollTop);
      expect(before).toBeGreaterThan(0);
      await overlay.press("PageUp");
      await expect
        .poll(() => reader.evaluate((element) => element.scrollTop))
        .toBeLessThan(before);
      expect(await outline.getAttribute("style")).toBe(placed);
      await overlay.press("Escape");

      // Shrinking follows the side being moved. At 200% the box is taller
      // than the window, so following its top would hide the bottom.
      const { width, height } = page.viewportSize()!;
      await page.setViewportSize({ width: 1024, height: 768 });
      await page
        .getByRole("combobox", { name: "Zoom", exact: true })
        .selectOption("2");
      await expect(page1).toBeVisible();
      await workspace
        .getByRole("group", { name: "Page tool" })
        .getByRole("button", { name: "Box a still" })
        .click();
      await overlay.press("Enter");
      await expect.poll(footInView).toBe(false);
      await overlay.press("ArrowDown");
      await expect.poll(footInView).toBe(true);
      await overlay.press("Shift+ArrowUp");
      await expect(outline).toHaveAttribute("style", /height: 49%/);
      expect(await footInView()).toBe(true);
      await overlay.press("Escape");
      await page.setViewportSize({ width, height });

      // The still and the typed quote are kept, and each opens from Library.
      await page.reload();
      await page
        .getByLabel("Development session credential")
        .fill(authorization);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      await page.getByLabel("Target project").selectOption(research);
      const library = page.getByRole("region", { name: "Research library" });
      for (const words of ["A scan crop", "Words typed from the scan."]) {
        await page
          .getByRole("navigation", { name: "Research", exact: true })
          .getByRole("button", { name: /^Library/ })
          .click();
        await library.getByRole("option").filter({ hasText: words }).click();
        await library.getByRole("button", { name: /^Open source/ }).click();
        await expect(
          words === "A scan crop"
            ? page1
            : workspace.getByRole("img", {
                name: "Saved picture of PDF page 1",
              }),
        ).toBeVisible();
      }
      return;
    }
    if (followup) {
      const spans = page1.locator(".pdf-text-layer span");
      await expect(spans.last()).toContainText("Line 201");
      const log = workspace.getByRole("button", { name: "Log quote · Q" });
      const marks = page1.locator(".pdf-highlight");
      const status = workspace.getByRole("status").filter({
        hasText:
          followup === "characters"
            ? "maximum 100,000 characters"
            : "maximum 200",
      });
      const selectShort = () =>
        spans.first().evaluate((span) => {
          const text = span.firstChild!;
          window
            .getSelection()!
            .setBaseAndExtent(text, 0, text, text.textContent!.length);
          return window.getSelection()!.toString();
        });
      expect(await selectShort()).toBe(firstPdfLine);
      await expect(log).toBeEnabled();
      await expect(marks).toHaveCount(1);
      const text = await selectText(page1);
      if (followup === "characters")
        expect(text.length).toBeGreaterThan(100_000);
      else {
        expect(text.length).toBeLessThanOrEqual(100_000);
        expect(await spans.count()).toBeGreaterThan(200);
      }
      await expect(status).toBeVisible();
      await expect(status).toContainText(/Select a (shorter|smaller) passage/);
      await expect(log).toBeDisabled();
      await expect(
        workspace.getByRole("button", { name: "Copy with citation" }),
      ).toBeDisabled();
      await expect(marks).toHaveCount(0);
      expect(quotePosts).toBe(0);
      await page1.evaluate(() => window.getSelection()!.removeAllRanges());
      await expect(status).toBeVisible();
      expect(await selectShort()).toBe(firstPdfLine);
      await expect(status).toHaveCount(0);
      await expect(log).toBeEnabled();
      await expect(marks).toHaveCount(1);
      await workspace.getByLabel("Quoted person").focus();
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      await expect(form.locator("blockquote")).toHaveJSProperty(
        "textContent",
        firstPdfLine,
      );
      await form.getByRole("button", { name: "Log quote · Q" }).click();
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      expect(quotePosts).toBe(1);
      expect(savedQuotes).toMatchObject([
        { content: { text: firstPdfLine, highlight: { page: 1 } } },
      ]);
      return;
    }
    await expect(page1.locator(".pdf-text-layer span").last()).toHaveText(
      secondPdfLine,
    );
    if (tallPageHeight) {
      const zoomControl = workspace.getByRole("combobox", {
        name: "Zoom",
        exact: true,
      });
      const scroll = workspace.locator(".pdf-page-scroll");
      const word = page1.locator(".pdf-text-layer span").last();
      const log = workspace.getByRole("button", { name: "Log quote · Q" });
      await scroll.focus();
      await scroll.evaluate((element) => {
        window.getSelection()!.removeAllRanges();
        element.scrollTop = 0;
      });
      await scroll.press("ArrowDown");
      await expect
        .poll(() => scroll.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
      // The native caret can remain on a line after the reader is manually
      // scrolled away from it. Extend it using a real keyboard event.
      await word.evaluate((span) => {
        window.getSelection()!.collapse(span.firstChild!, 0);
      });
      await scroll.evaluate((element) => {
        element.scrollTop = 0;
      });
      expect(
        await word.evaluate((span) => {
          const viewport = span.closest(".pdf-page-scroll")!;
          return (
            span.getBoundingClientRect().top >
            viewport.getBoundingClientRect().bottom
          );
        }),
      ).toBe(true);
      await page.keyboard.press("Shift+ArrowRight");
      await expect
        .poll(() =>
          scroll.evaluate((element) => {
            const selection = window.getSelection()!;
            const last = [
              ...element.querySelectorAll(
                '[data-pdf-page="1"] .pdf-text-layer span',
              ),
            ].at(-1)!;
            if (!last.contains(selection.focusNode) || selection.isCollapsed)
              return { text: selection.toString(), visible: false };
            const range = document.createRange();
            range.setStart(selection.focusNode!, selection.focusOffset);
            range.collapse(true);
            const caret = range.getBoundingClientRect();
            const viewport = element.getBoundingClientRect();
            return {
              text: selection.toString().trim(),
              visible:
                caret.height > 0 &&
                caret.top >= viewport.top &&
                caret.bottom <= viewport.top + element.clientHeight,
            };
          }),
        )
        .toEqual({ text: "The", visible: true });
      await scroll.evaluate((element) => {
        window.getSelection()!.removeAllRanges();
        element.scrollTop = 0;
      });
      let initialRect: number[] | undefined;
      for (const [zoom, key] of [
        [0.75, "Home"],
        [1, "ArrowDown"],
        [2, "End"],
      ] as const) {
        await zoomControl.focus();
        await zoomControl.press(key);
        if (zoom === 0.75) await zoomControl.press("ArrowDown");
        await expect(zoomControl).toHaveValue(String(zoom));
        await expect(page1).toBeVisible();
        await expect(word).toHaveText(secondPdfLine);
        const geometry = await page1.evaluate((element) => ({
          width: element.getBoundingClientRect().width,
          height: element.getBoundingClientRect().height,
          availableWidth: element.parentElement!.clientWidth,
        }));
        expect(geometry.width).toBeCloseTo(geometry.availableWidth * zoom, 0);
        expect(geometry.height / geometry.width).toBeCloseTo(
          tallPageHeight / 1440,
          2,
        );
        expect(
          await scroll.evaluate(
            (element) => element.scrollHeight > element.clientHeight,
          ),
        ).toBe(true);
        await word.scrollIntoViewIfNeeded();
        const point = await word.evaluate((span) => {
          const range = document.createRange();
          range.setStart(span.firstChild!, 0);
          range.setEnd(span.firstChild!, 3);
          const rect = range.getBoundingClientRect();
          return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          };
        });
        await page.mouse.dblclick(point.x, point.y);
        await expect
          .poll(() =>
            page.evaluate(() => window.getSelection()?.toString().trim()),
          )
          .toBe("The");
        await expect(log).toBeEnabled();
        const mark = page1.locator(".pdf-highlight");
        await expect(mark).toHaveCount(1);
        expect(await highlightsCoverText(page1)).toBe(true);
        const rect = await mark.evaluate((element: HTMLElement) => {
          const { left, top, width, height } = element.style;
          return [left, top, width, height].map(parseFloat);
        });
        expect(rect[1]).toBeGreaterThan(95);
        if (initialRect)
          rect.forEach((value, i) =>
            expect(value).toBeCloseTo(initialRect![i]!, 1),
          );
        else initialRect = rect;
      }
      await workspace.getByLabel("Quoted person").focus();
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      await expect(form.locator("blockquote")).toHaveText("The");
      await form.getByRole("button", { name: "Log quote · Q" }).click();
      const preview = workspace.getByRole("img", {
        name: "Saved picture of PDF page 1",
      });
      await expect(preview).toBeVisible();
      await expect
        .poll(() =>
          preview.evaluate((image: HTMLImageElement) => image.naturalWidth),
        )
        .toBeGreaterThanOrEqual(700);
      await expect(
        workspace.locator(".pdf-saved-page .pdf-highlight"),
      ).toHaveCount(1);
      expect(
        await highlightsCoverText(workspace.locator(".pdf-saved-page")),
      ).toBe(true);
      return;
    }
    if (boundaryRegression) {
      const log = workspace.getByRole("button", { name: "Log quote · Q" });
      const hint = workspace.getByText(
        "Select text within a single PDF page to log a quote.",
      );
      await expect(log).toBeDisabled();
      await expect(hint).toHaveCount(0);
      await expect(page1.locator(".pdf-highlight")).toHaveCount(0);
      await workspace
        .locator("h3")
        .first()
        .evaluate((heading) => {
          const text = heading.firstChild!;
          window.getSelection()!.setBaseAndExtent(text, 0, text, 3);
        });
      await expect(log).toBeDisabled();
      await expect(hint).toHaveCount(0);
    }
    expect(await selectText(page1)).toBe(`${firstPdfLine}\n${secondPdfLine}`);
    await expect(page1.locator(".pdf-highlight")).toHaveCount(2);
    expect(await highlightsCoverText(page1)).toBe(true);
    const bounds = await page1
      .locator(".pdf-highlight")
      .evaluateAll((marks) =>
        marks.map((mark) => (mark as HTMLElement).style.top),
      );
    if (boundaryRegression) {
      const hint = "Select text within a single PDF page to log a quote.";
      const status = workspace.getByRole("status").filter({ hasText: hint });
      const log = workspace.getByRole("button", { name: "Log quote · Q" });
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      const marks = page1.locator(".pdf-highlight");
      const exact = `${firstPdfLine}\n${secondPdfLine}`;
      const rectangles = () =>
        marks.evaluateAll((elements) =>
          elements.map((element) => {
            const { left, top, width, height } = (element as HTMLElement).style;
            return {
              x: parseFloat(left) / 100,
              y: parseFloat(top) / 100,
              width: parseFloat(width) / 100,
              height: parseFloat(height) / 100,
            };
          }),
        );
      const original = await rectangles();
      const rejected = async () => {
        await expect(status).toBeVisible();
        await expect(log).toBeDisabled();
        await expect(marks).toHaveCount(0);
        await expect(form.locator("blockquote")).toHaveCount(0);
        expect(quotePosts).toBe(0);
        expect(savedQuotes).toHaveLength(0);
      };
      const recovered = async () => {
        expect(await selectText(page1)).toBe(exact);
        await expect(status).toHaveCount(0);
        await expect(log).toBeEnabled();
        await expect(marks).toHaveCount(2);
        const actual = await rectangles();
        actual.forEach((rect, i) => {
          for (const key of ["x", "y", "width", "height"] as const)
            expect(rect[key]).toBeCloseTo(original[i]![key], 4);
        });
      };
      const crossBoundary = (reverse: boolean) =>
        page1.evaluate((element, reverse) => {
          const inside = element.querySelector(
            ".pdf-text-layer span",
          )!.firstChild!;
          const outside = element
            .closest(".pdf-workspace")!
            .querySelector("h3")!.firstChild!;
          const selection = window.getSelection()!;
          if (reverse) selection.setBaseAndExtent(outside, 3, inside, 0);
          else selection.setBaseAndExtent(inside, 0, outside, 3);
        }, reverse);
      await expect(status).toHaveCount(0);
      await crossBoundary(false);
      await rejected();
      await recovered();
      await crossBoundary(true);
      await rejected();
      await recovered();

      // Do not begin a text drag with an existing native selection (which can
      // start drag-and-drop rather than selecting a new range).
      await page1.evaluate(() => window.getSelection()!.removeAllRanges());
      await expect(log).toBeDisabled();
      await expect(marks).toHaveCount(0);
      await expect(status).toHaveCount(0);
      // Native mouse selection, in addition to both deterministic endpoint orders.
      const span = page1.locator(".pdf-text-layer span").first();
      // The page control is immediately above the scroll pane, unlike the
      // saved-quotes heading below the full page. Both drag endpoints can be
      // visible together at the default test viewport.
      const outside = workspace.locator(".pdf-page-box span").first();
      await span.scrollIntoViewIfNeeded();
      await outside.scrollIntoViewIfNeeded();
      const from = (await span.boundingBox())!;
      const to = (await outside.boundingBox())!;
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        to.x + Math.min(12, to.width / 2),
        to.y + to.height / 2,
        { steps: 15 },
      );
      await page.mouse.up();
      const shape = await page1.evaluate((element) => {
        const layer = element.querySelector(".pdf-text-layer")!;
        const selection = window.getSelection()!;
        return {
          collapsed: selection.isCollapsed,
          count: selection.rangeCount,
          anchor: layer.contains(selection.anchorNode),
          focus: layer.contains(selection.focusNode),
        };
      });
      expect(shape).toEqual({
        collapsed: false,
        count: 1,
        anchor: true,
        focus: false,
      });
      await rejected();
      await workspace.getByRole("button", { name: "Next page" }).click();
      const page2 = workspace.getByRole("group", { name: "PDF page 2" });
      await expect(page2.locator(".pdf-text-layer span").first()).toHaveText(
        "Rotated finding.",
      );
      await expect(status).toHaveCount(0);
      await expect(log).toBeDisabled();
      await workspace
        .getByRole("textbox", { name: /PDF page number/ })
        .fill("3");
      await workspace
        .getByRole("textbox", { name: /PDF page number/ })
        .press("Enter");
      await expect(workspace.getByText("Image-only page.")).toBeVisible();
      await expect(status).toHaveCount(0);
      await expect(log).toBeDisabled();
      await workspace
        .getByRole("textbox", { name: /PDF page number/ })
        .fill("1");
      await workspace
        .getByRole("textbox", { name: /PDF page number/ })
        .press("Enter");
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        firstPdfLine,
      );
      await expect(status).toHaveCount(0);
      await recovered();
      await expect(form.locator("blockquote")).toHaveJSProperty(
        "textContent",
        exact,
      );
      await workspace.getByLabel("PDF page reader").focus();
      await recovered();
      await page.keyboard.press("q");
      await expect(
        workspace.getByRole("img", { name: "Saved picture of PDF page 1" }),
      ).toBeVisible();
      expect(quotePosts).toBe(1);
      expect(savedQuotes).toMatchObject([
        { content: { text: exact, highlight: { page: 1 } } },
      ]);
      const saved = savedQuotes[0] as {
        content: { highlight: { rectangles: typeof original } };
      };
      expect(saved.content.highlight.rectangles).toHaveLength(original.length);
      saved.content.highlight.rectangles.forEach((rect, i) => {
        for (const key of ["x", "y", "width", "height"] as const)
          expect(rect[key]).toBeCloseTo(original[i]![key], 4);
      });
      return;
    }
    await page1.evaluate((element) => {
      const start = element.querySelector(".pdf-text-layer span")!.firstChild!;
      const end = element
        .closest(".pdf-workspace")!
        .querySelector("h3")!.firstChild!;
      window.getSelection()!.setBaseAndExtent(start, 0, end, 3);
    });
    await expect(
      workspace.getByRole("button", { name: "Log quote · Q" }),
    ).toBeDisabled();
    expect(await selectText(page1)).toBe(`${firstPdfLine}\n${secondPdfLine}`);
    await expect(
      workspace.getByRole("button", { name: "Copy with citation" }),
    ).toBeEnabled();
    await page.evaluate(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("Denied");
          },
        },
      }),
    );
    await workspace.getByRole("button", { name: "Copy with citation" }).click();
    await expect(workspace.getByLabel("Citation to copy")).toHaveValue(
      `${firstPdfLine}\n${secondPdfLine}\n\n— Public record.pdf, p. 1`,
    );
    expect(quotePosts).toBe(0);
    await workspace.getByLabel("Quoted person").focus();
    await expect(
      workspace.getByRole("button", { name: "Next page" }),
    ).toBeDisabled();
    await workspace.getByRole("button", { name: "Clear", exact: true }).click();
    expect(savedQuotes).toHaveLength(0);

    await workspace
      .getByRole("combobox", { name: "Zoom", exact: true })
      .selectOption("1.5");
    await expect(page1).toBeVisible();
    const idleForm = workspace.getByRole("form", { name: "Log PDF quote" });
    await idleForm.getByLabel("Quoted person").fill("Mira Chen");
    await idleForm.getByLabel("Role or title").fill("Researcher");
    await idleForm.getByRole("button", { name: "Add topics or note" }).click();
    await idleForm.getByLabel("Topics").fill("Court records");
    await idleForm.getByLabel("Note").fill("Verify on page one.");
    await expect(
      idleForm.getByRole("button", { name: "Log quote · Q" }),
    ).toBeDisabled();
    await idleForm.evaluate((element: HTMLFormElement) =>
      element.requestSubmit(),
    );
    expect(quotePosts).toBe(0);
    expect(await selectText(page1)).toBe(`${firstPdfLine}\n${secondPdfLine}`);
    await expect(page1.locator(".pdf-highlight")).toHaveCount(2);
    const zoomed = await page1
      .locator(".pdf-highlight")
      .evaluateAll((marks) =>
        marks.map((mark) => (mark as HTMLElement).style.top),
      );
    expect(parseFloat(zoomed[0]!)).toBeCloseTo(parseFloat(bounds[0]!), 1);
    expect(parseFloat(zoomed[1]!)).toBeCloseTo(parseFloat(bounds[1]!), 1);

    await workspace.getByLabel("Quoted person").focus();
    const form = workspace.getByRole("form", { name: "Log PDF quote" });
    await expect(form.locator("blockquote")).toHaveJSProperty(
      "textContent",
      `${firstPdfLine}\n${secondPdfLine}`,
    );
    await expect(form.getByLabel("Quoted person")).toHaveValue("Mira Chen");
    await expect(form.getByLabel("Role or title")).toHaveValue("Researcher");
    await expect(form.getByLabel("Topics")).toHaveValue("Court records");
    await expect(form.getByLabel("Note")).toHaveValue("Verify on page one.");
    denyCapture = true;
    await form.getByRole("button", { name: "Log quote · Q" }).click();
    await expect(form.getByRole("alert")).toContainText("PDF capture denied.");
    await expect(form.getByLabel("Note")).toHaveValue("Verify on page one.");
    expect(savedQuotes).toHaveLength(0);
    denyCapture = false;
    await form.getByRole("button", { name: "Log quote · Q" }).click();
    const preview = workspace.getByRole("img", {
      name: "Saved picture of PDF page 1",
    });
    await expect(preview).toBeVisible();
    await expect
      .poll(() =>
        preview.evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(2000);
    await expect(
      workspace.locator(".pdf-saved-page .pdf-highlight"),
    ).toHaveCount(2);
    expect(
      await highlightsCoverText(workspace.locator(".pdf-saved-page")),
    ).toBe(true);
    expect(savedQuotes).toMatchObject([
      {
        content: {
          text: `${firstPdfLine}\n${secondPdfLine}`,
          highlight: { page: 1 },
          location: "p. 1",
          speaker: "Mira Chen",
          speakerTitle: "Researcher",
        },
        topics: ["Court records"],
        notes: "Verify on page one.",
      },
    ]);

    await workspace
      .getByRole("button", { name: "Edit selected quote" })
      .click();
    const quoteText = page.getByLabel("Quote text");
    await expect(quoteText).toHaveValue(`${firstPdfLine}\n${secondPdfLine}`);
    await expect(quoteText).toHaveJSProperty("readOnly", true);
    await page.getByLabel("Quote note").fill("Checked against page one.");
    const [edited] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PATCH" &&
          response.url().includes(`/projects/${research}/items/`),
      ),
      page.getByRole("button", { name: "Save changes" }).click(),
    ]);
    expect(edited.ok()).toBe(true);
    expect(await edited.json()).toMatchObject({
      content: {
        text: `${firstPdfLine}\n${secondPdfLine}`,
        highlight: { page: 1 },
      },
      notes: "Checked against page one.",
    });
    await expect(quoteText).toHaveCount(0);

    await workspace.getByRole("button", { name: "Back to PDF" }).click();
    await workspace.getByRole("button", { name: "Next page" }).click();
    const rotated = workspace.getByRole("group", { name: "PDF page 2" });
    await expect(rotated).toBeVisible();
    expect(await selectText(rotated)).toBe("Rotated finding.");
    await expect(rotated.locator(".pdf-highlight")).toHaveCount(1);
    const geometry = await rotated
      .locator(".pdf-highlight")
      .evaluate((mark) => {
        const style = (mark as HTMLElement).style;
        return {
          left: parseFloat(style.left),
          top: parseFloat(style.top),
          width: parseFloat(style.width),
          height: parseFloat(style.height),
        };
      });
    expect(geometry.left).toBeGreaterThan(74);
    expect(geometry.left).toBeLessThan(81);
    expect(geometry.top).toBeCloseTo((100 * 20) / 240, 0);
    expect(geometry.height).toBeGreaterThan(geometry.width);
    expect(await highlightsCoverText(rotated)).toBe(true);
    await workspace.getByRole("textbox", { name: /PDF page number/ }).fill("3");
    await workspace
      .getByRole("textbox", { name: /PDF page number/ })
      .press("Enter");
    await expect(workspace.getByText("Image-only page.")).toBeVisible();
    await expect(
      workspace.getByRole("button", { name: "Log quote · Q" }),
    ).toBeDisabled();
    await workspace
      .getByRole("button", { name: /The record includes the first finding/ })
      .click();
    await expect(preview).toBeVisible();

    await page.getByLabel("Target project").selectOption(secondProject);
    await expect(workspace).toHaveCount(0);
    await page.getByLabel("Target project").selectOption(research);
    denyDocument = true;
    await page
      .getByRole("button", { name: "Public record.pdf", exact: true })
      .click();
    await expect(workspace.getByRole("alert")).toContainText(
      "PDF access denied.",
    );
    await expect(workspace.locator(".pdf-text-layer")).toHaveCount(0);
    await expect(workspace.getByLabel("Saved PDF quotes")).toHaveCount(0);
    denyDocument = false;
    await workspace.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page1).toBeVisible();
    await page.getByRole("button", { name: "← Sources", exact: true }).click();
    unavailableDocument = true;
    await page
      .getByRole("button", { name: "Public record.pdf", exact: true })
      .click();
    await expect(workspace.getByRole("alert")).toContainText(
      "PDF temporarily unavailable.",
    );
    await expect(workspace.getByLabel("Saved PDF quotes")).toBeVisible();
    unavailableDocument = false;
    await workspace.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
      firstPdfLine,
    );
    await page.getByRole("button", { name: "← Sources", exact: true }).click();
    pauseDocument = true;
    try {
      await page
        .getByRole("button", { name: "Public record.pdf", exact: true })
        .click();
      await expect.poll(() => documentRequested).toBe(true);
      await page.getByLabel("Target project").selectOption(secondProject);
      await expect(workspace).toHaveCount(0);
    } finally {
      resumeDocument();
    }
    await expect(
      page.getByRole("button", { name: "Public record.pdf", exact: true }),
    ).toHaveCount(0);
  } finally {
    // The request paused above can still be on its way to the fixture server.
    await page.context().unrouteAll({ behavior: "wait" });
    await cloud.close();
    await database.close();
  }
}

test("#1263 a PDF citation save keeps the note on its selected passage", async ({
  page,
}) => {
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "citation",
  );
});

test("rejects PDF boundary selections with accessible feedback and saves exact recovery", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(page, true);
});

for (const limit of ["characters", "rectangles"] as const) {
  test(`explains PDF selection overflow (${limit}) and saves exact recovery`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await pdfWorkspaceScenario(page, false, undefined, limit);
  });
}

test("historical PDF has no Retry and retains saved quote metadata on reopening", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(page, false, undefined, "historical");
});

test("adds a file in Sources, logs an exact multiline selection at zoom, and reopens the retained page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(page, false);
});

test("imports and reopens a restricted PDF and refuses password-required and oversized files", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(page, false, undefined, "restricted");
});

for (const height of [8000, 14400] as const) {
  test(`fits a 1440 by ${height} PDF by width and preserves selected words at all zooms`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await pdfWorkspaceScenario(page, false, height);
  });
}

test("#1027 replays a cancelled committed PDF link across Add entry paths, but not after confirmation or a scope change", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const database = await createMigratedCloudTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const cloud = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    publicPdfReader: async () => pdfFixture(firstPdfLine),
  });
  const link = "https://example.org/cancelled.pdf";
  const owner = randomUUID();
  const other = randomUUID();
  const auth = (user: string) => ({
    authorization: `Bearer ${user}|fixture:${user}`,
  });
  const writes: {
    projectId: string;
    authorization: string | undefined;
    key: string;
    sourceId: string;
  }[] = [];
  // One barrier per cancelled request: wait only after real catalog commit.
  let held: { promise: Promise<void>; release: () => void } | undefined;
  function holdNextReceipt() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => (release = resolve));
    held = { promise, release };
  }
  let deliveredOrDiscarded = 0;
  try {
    for (const user of [owner, other]) {
      const registered = await cloud.inject({
        method: "POST",
        url: "/api/session/register",
        headers: auth(user),
        payload: { displayName: `PDF researcher ${user}` },
      });
      expect(registered.statusCode, registered.body).toBe(200);
    }
    async function project(name: string) {
      const created = await cloud.inject({
        method: "POST",
        url: "/api/projects",
        headers: auth(owner),
        payload: { name },
      });
      expect(created.statusCode, created.body).toBe(201);
      return created.json<{ id: string }>().id;
    }
    const first = await project("PDF retry project");
    const second = await project("Other PDF retry project");
    // Synthetic existing membership: use the same project for the account
    // boundary rather than conflating an account change with a project change.
    await database.query(
      "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'editor')",
      [second, other],
    );
    async function rows(projectId: string) {
      const response = await cloud.inject({
        url: `/api/projects/${projectId}/sources`,
        headers: auth(owner),
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ id: string; kind: string }[]>();
    }
    await page.route("**/cloud-api/api/**", async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      const url = target.pathname.slice("/cloud-api".length) + target.search;
      const headers = await request.allHeaders();
      const isPdf =
        request.method() === "POST" && url.endsWith("/pdfs/from-url");
      const barrier = isPdf ? held : undefined;
      const response = await cloud.inject({
        method: request.method() as "GET" | "POST" | "PATCH" | "DELETE",
        url,
        headers,
        ...(request.postDataBuffer()
          ? { payload: request.postDataBuffer()! }
          : {}),
      });
      if (isPdf) {
        expect(response.statusCode, response.body).toBe(201);
        const body = request.postDataJSON() as {
          url: string;
          idempotencyKey: string;
        };
        expect(body.url).toBe(link);
        writes.push({
          projectId: url.split("/")[3]!,
          authorization: headers.authorization,
          key: body.idempotencyKey,
          sourceId: response.json<{ id: string }>().id,
        });
      }
      if (barrier) {
        await barrier.promise;
        // The user already cancelled; discard the receipt like a lost network
        // response. Chromium may already have cancelled the intercepted route.
        await route.abort().catch(() => {});
        deliveredOrDiscarded++;
        return;
      }
      await route.fulfill({
        status: response.statusCode,
        body: response.rawPayload,
        ...(response.headers.etag
          ? { headers: { etag: String(response.headers.etag) } }
          : {}),
        ...(response.headers["content-type"]
          ? { contentType: String(response.headers["content-type"]) }
          : {}),
      });
    });

    async function connect(user: string, projectId: string) {
      await page
        .getByLabel("Development session credential")
        .fill(auth(user).authorization);
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      await page.getByLabel("Target project").selectOption(projectId);
    }
    const dialog = page.getByRole("dialog", { name: "Add a source" });
    const workspace = page.getByLabel("PDF workspace");
    async function submit(entry: "Link" | "PDF") {
      await page.getByRole("button", { name: "+ Add source" }).click();
      await dialog.getByRole("tab", { name: entry, exact: true }).click();
      if (entry === "PDF") {
        await dialog.getByRole("radio", { name: "Public URL" }).click();
        await dialog.getByLabel("PDF URL").fill(link);
      } else await dialog.getByLabel("Link", { exact: true }).fill(link);
      await dialog
        .getByRole("button", { name: "Add source", exact: true })
        .click();
    }
    async function cancelCommitted(entry: "Link" | "PDF", count: number) {
      holdNextReceipt();
      await submit(entry);
      await expect.poll(() => writes.length).toBe(count);
      await expect(dialog.getByRole("status")).toHaveText("Saving…");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const discarded = deliveredOrDiscarded;
      held!.release();
      held = undefined;
      await expect.poll(() => deliveredOrDiscarded).toBe(discarded + 1);
      await expect(workspace).toHaveCount(0);
    }
    async function confirmed(entry: "Link" | "PDF", count: number) {
      await submit(entry);
      await expect.poll(() => writes.length).toBe(count);
      await expect(dialog).toHaveCount(0);
      await expect(workspace).toHaveCount(0);
      // Injected requests have no runtime worker. Prepare the retained PDF
      // pages through the same durable path as the other reader fixtures.
      while (await catalog.library.runPdfPreparationOnce(preparePdfPage)) {}
      // Adding stays on Sources. Open the confirmed row by ID because a
      // deliberate repeat can have the same title as the original.
      const { sourceId } = writes[count - 1]!;
      await page
        .locator(`[data-srow="${sourceId}"]`)
        .getByRole("button", { name: link, exact: true })
        .click();
      await expect(workspace).toBeVisible();
      await expect(
        workspace
          .getByRole("group", { name: "PDF page 1" })
          .locator(".pdf-text-layer span")
          .first(),
      ).toHaveText(firstPdfLine, { timeout: 30_000 });
      await page
        .getByRole("button", { name: "← Sources", exact: true })
        .click();
      await expect(workspace).toHaveCount(0);
    }

    await page.goto("/");
    await connect(owner, first);
    await cancelCommitted("Link", 1);
    expect(await rows(first)).toMatchObject([
      { id: writes[0]!.sourceId, kind: "pdf" },
    ]);

    // Retry by the other entry path: same key, same actual stored row.
    await confirmed("PDF", 2);
    expect(writes[1]).toEqual(writes[0]);
    expect(await rows(first)).toMatchObject([
      { id: writes[0]!.sourceId, kind: "pdf" },
    ]);

    // Confirmation retires the pending intent; deliberate repeat is a new PDF.
    await confirmed("Link", 3);
    expect(writes[2]!.key).not.toBe(writes[1]!.key);
    expect(writes[2]!.sourceId).not.toBe(writes[1]!.sourceId);
    expect((await rows(first)).map(({ id }) => id).sort()).toEqual(
      [writes[0]!.sourceId, writes[2]!.sourceId].sort(),
    );

    // Leave a new, unanswered intent behind before changing project.
    await cancelCommitted("PDF", 4);
    await page.getByLabel("Target project").selectOption(second);
    await cancelCommitted("Link", 5);
    expect(writes[4]).toMatchObject({
      projectId: second,
      authorization: auth(owner).authorization,
    });
    expect(writes[4]!.key).not.toBe(writes[3]!.key);
    expect(await rows(second)).toMatchObject([
      { id: writes[4]!.sourceId, kind: "pdf" },
    ]);

    // Change the development credential in the same browser document and
    // project: even a module-global registry must not leak the old key.
    await connect(other, second);
    await confirmed("PDF", 6);
    expect(writes[5]).toMatchObject({
      projectId: second,
      authorization: auth(other).authorization,
    });
    expect(writes[5]!.key).not.toBe(writes[4]!.key);
    expect((await rows(second)).map(({ id }) => id).sort()).toEqual(
      [writes[4]!.sourceId, writes[5]!.sourceId].sort(),
    );
    expect(new Set(writes.map(({ key }) => key)).size).toBe(5);
  } finally {
    held?.release();
    await cloud.close();
    await database.close();
  }
});

test("Viewer finds across printed PDF pages and copies exact words with citation without logging", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(page, false, undefined, undefined, true);
});

test("300-page PDF turns pages and accepts typing during indexing, then reports exact counts", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(page, false, undefined, undefined, false, true);
});

test("a keyboard selection starts at the first text in view, not at the top of the page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "keyboard",
  );
});

test("search hits, light keywords, role-only quotes and zoom from a logged quote", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "review",
  );
});

test("adjacent PDF ranges require confirmation for Log, Q and native copy, retain cancellation and reject replaced intent", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "cross-page",
  );
});

test("a PDF shows real page progress, opens without a failed page and tries that page again", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "preparing",
  );
});

test("RS-1046 a PDF opens at its first keyword hit, on the right page and words", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "first-hit",
  );
});

test("#1005 either end of a selection moves by its handle, and logged quotes stay marked", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "handles",
  );
});

test("#1005 Shift+Right and a held handle cross the PDF page break", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "selection-edges",
  );
});

test("RS-1233 recognizes raster PDF text locally, finds and quotes it, and permits retry on blank pages", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "ocr",
  );
});

test("RS-1233 recognized words in an entirely scanned PDF retain an unfinished quote through citation edits and reopening", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await pdfWorkspaceScenario(
    page,
    false,
    undefined,
    undefined,
    false,
    false,
    "ocr-scan-only",
  );
});
