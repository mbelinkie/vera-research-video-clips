import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { SharedProjectCatalog } from "@research-video/catalog";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  firstPdfLine,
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
) {
  const database = await createMigratedCloudTestDatabase();
  const cloud = createCloudApi({
    catalog: new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    ),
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
    await page.route("**/cloud-api/api/**", async (route) => {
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
          workspace.getByRole("button", { name: "Log selected text" }),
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
          .getByRole("button", { name: "Back to Sources", exact: true })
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
        followup === "restricted"
          ? restrictedPdfFixture()
          : pdfFixture(firstPdfLine, false, tallPageHeight, followup),
    });
    await page.getByRole("button", { name: "Add source", exact: true }).click();

    const page1 = workspace.getByRole("group", { name: "PDF page 1" });
    await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
      firstPdfLine,
      { timeout: 30_000 },
    );
    if (followup === "restricted") {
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
        workspace.getByRole("button", { name: "Log selected text" }),
      ).toBeEnabled();
      await workspace.getByRole("button", { name: "Next page" }).click();
      await expect(
        workspace
          .getByRole("group", { name: "PDF page 2" })
          .locator(".pdf-text-layer span")
          .first(),
      ).toHaveText("Rotated finding.");
      await workspace.getByLabel("PDF page", { exact: true }).selectOption("3");
      await expect(
        workspace.getByText("This page has no selectable text."),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Back to Sources", exact: true })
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
      await workspace.getByLabel("PDF page", { exact: true }).selectOption("1");
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        firstPdfLine,
      );
      await page
        .getByRole("button", { name: "Back to Sources", exact: true })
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
      await expect(
        page
          .getByRole("alert")
          .filter({ hasText: "Password-protected PDFs cannot be imported." }),
      ).toBeVisible();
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
      await expect(
        workspace.getByRole("group", { name: "PDF page 1" }),
      ).toBeVisible();
      expect(await sources()).toHaveLength(2);
      return;
    }
    if (followup) {
      const spans = page1.locator(".pdf-text-layer span");
      await expect(spans.last()).toContainText("Line 201");
      const log = workspace.getByRole("button", { name: "Log selected text" });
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
      await expect(marks).toHaveCount(0);
      expect(quotePosts).toBe(0);
      await page1.evaluate(() => window.getSelection()!.removeAllRanges());
      await expect(status).toBeVisible();
      expect(await selectShort()).toBe(firstPdfLine);
      await expect(status).toHaveCount(0);
      await expect(log).toBeEnabled();
      await expect(marks).toHaveCount(1);
      await log.click();
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      await expect(form.locator("blockquote")).toHaveJSProperty(
        "textContent",
        firstPdfLine,
      );
      await form.getByRole("button", { name: "Save quote" }).click();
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
      const zoomControl = workspace.getByLabel("Zoom");
      const scroll = workspace.locator(".pdf-page-scroll");
      const word = page1.locator(".pdf-text-layer span").last();
      const log = workspace.getByRole("button", { name: "Log selected text" });
      let initialRect: number[] | undefined;
      for (const [zoom, key] of [
        [0.75, "Home"],
        [1, "ArrowDown"],
        [2, "End"],
      ] as const) {
        await zoomControl.focus();
        await zoomControl.press(key);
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
      await log.click();
      const form = workspace.getByRole("form", { name: "Log PDF quote" });
      await expect(form.locator("blockquote")).toHaveText("The");
      await form.getByRole("button", { name: "Save quote" }).click();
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
      const log = workspace.getByRole("button", { name: "Log selected text" });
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
      const log = workspace.getByRole("button", { name: "Log selected text" });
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
        await expect(form).toHaveCount(0);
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
      const outside = workspace.locator(".research-toolbar label").first();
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
      await workspace.getByLabel("PDF page", { exact: true }).selectOption("3");
      await expect(
        workspace.getByText("This page has no selectable text."),
      ).toBeVisible();
      await expect(status).toHaveCount(0);
      await expect(log).toBeDisabled();
      await workspace.getByLabel("PDF page", { exact: true }).selectOption("1");
      await expect(page1.locator(".pdf-text-layer span").first()).toHaveText(
        firstPdfLine,
      );
      await expect(status).toHaveCount(0);
      await recovered();
      await log.click();
      await expect(form.locator("blockquote")).toHaveJSProperty(
        "textContent",
        exact,
      );
      await form.getByRole("button", { name: "Save quote" }).click();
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
      workspace.getByRole("button", { name: "Log selected text" }),
    ).toBeDisabled();
    expect(await selectText(page1)).toBe(`${firstPdfLine}\n${secondPdfLine}`);
    await workspace.getByRole("button", { name: "Log selected text" }).click();
    await workspace
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    expect(savedQuotes).toHaveLength(0);

    await workspace.getByLabel("Zoom").selectOption("1.5");
    await expect(page1).toBeVisible();
    expect(await selectText(page1)).toBe(`${firstPdfLine}\n${secondPdfLine}`);
    await expect(page1.locator(".pdf-highlight")).toHaveCount(2);
    const zoomed = await page1
      .locator(".pdf-highlight")
      .evaluateAll((marks) =>
        marks.map((mark) => (mark as HTMLElement).style.top),
      );
    expect(parseFloat(zoomed[0]!)).toBeCloseTo(parseFloat(bounds[0]!), 1);
    expect(parseFloat(zoomed[1]!)).toBeCloseTo(parseFloat(bounds[1]!), 1);

    await workspace.getByRole("button", { name: "Log selected text" }).click();
    const form = workspace.getByRole("form", { name: "Log PDF quote" });
    await expect(form.locator("blockquote")).toHaveJSProperty(
      "textContent",
      `${firstPdfLine}\n${secondPdfLine}`,
    );
    await form.getByLabel("Topics").fill("Court records");
    await form.getByLabel("Note").fill("Verify on page one.");
    denyCapture = true;
    await form.getByRole("button", { name: "Save quote" }).click();
    await expect(form.getByRole("alert")).toContainText("PDF capture denied.");
    await expect(form.getByLabel("Note")).toHaveValue("Verify on page one.");
    expect(savedQuotes).toHaveLength(0);
    denyCapture = false;
    await form.getByRole("button", { name: "Save quote" }).click();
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
    await workspace.getByLabel("PDF page", { exact: true }).selectOption("3");
    await expect(
      workspace.getByText("This page has no selectable text."),
    ).toBeVisible();
    await expect(
      workspace.getByRole("button", { name: "Log selected text" }),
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
    await page
      .getByRole("button", { name: "Back to Sources", exact: true })
      .click();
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
    await page
      .getByRole("button", { name: "Back to Sources", exact: true })
      .click();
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
    await cloud.close();
    await database.close();
  }
}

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
  const cloud = createCloudApi({
    catalog: new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
    ),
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
      await expect(workspace).toBeVisible();
      await expect(
        workspace
          .getByRole("group", { name: "PDF page 1" })
          .locator(".pdf-text-layer span")
          .first(),
      ).toHaveText(firstPdfLine, { timeout: 30_000 });
      await page
        .getByRole("button", { name: "Back to Sources", exact: true })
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
