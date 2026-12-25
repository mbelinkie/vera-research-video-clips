// Source screens the whole-window capture opens although no locked design
// region exists for them (#805). They stay out of APP_STATES, which is only
// for states a fidelity region or the state book measures.
import { APP_STATE_OPENERS } from "./visual-fidelity-capture.mjs";
import { pdfFixture } from "../tests/fixtures/pdf-document.ts";

const WAIT = { state: "visible", timeout: 30_000 };
export const PDF_TITLE = "Northfield heat report.pdf";
// Like any real PDF this has bytes that are not text (compressed pages and the
// usual binary marker), so a reader that decodes it as text fails.
export const pdfBytes = Buffer.concat([
  pdfFixture(undefined, true),
  Buffer.from("%\xe2\xe3\xcf\xd3\n", "latin1"),
]);

/** Add the synthetic PDF as the page's signed-in member. The key is fixed, so
 * asking again returns the same source. */
export async function addPdfSource(page, app) {
  const session = await page.request.get(`${app.origin}/cloud-api/api/session`);
  const response = await page.request.post(
    `${app.origin}/cloud-api/api/projects/${app.sampleProject}/pdfs/from-file`,
    {
      headers: {
        origin: app.origin,
        "x-vera-csrf": (await session.json()).csrfToken,
      },
      multipart: {
        metadata: JSON.stringify({
          title: PDF_TITLE,
          idempotencyKey: "pdf-795",
        }),
        pdf: {
          name: PDF_TITLE,
          mimeType: "application/pdf",
          buffer: pdfBytes,
        },
      },
    },
  );
  if (!response.ok())
    throw new Error(`PDF: ${response.status()} ${await response.text()}`);
}

async function openSource(page, app, title, ready) {
  await APP_STATE_OPENERS.sources(page, app);
  await page.getByRole("button", { name: title }).first().click();
  const workspace = page.getByRole("region", { name: "Source workspace" });
  await ready(workspace).waitFor(WAIT);
}

export const COMPOSITION_OPENERS = {
  // The picture itself: the img appears only once its kept copy is read.
  "source-image": (page, app) =>
    openSource(page, app, /^Thermal map, Fairmount block/, (workspace) =>
      workspace.locator(".stills-preview-frame img"),
    ),
  "source-typed": (page, app) =>
    openSource(page, app, /^Shade: A Civic History/, (workspace) =>
      workspace.locator('[data-f="other-logged"]'),
    ),
  "source-pdf": async (page, app) => {
    await addPdfSource(page, app);
    await openSource(page, app, PDF_TITLE, (workspace) =>
      workspace.getByRole("group", { name: "PDF page 1" }),
    );
  },
};
