import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  PdfPreparationStatusSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  PdfPreparationPanel,
  pdfPreparationPoll,
} from "./pdf-preparation-panel.tsx";
import { pdfImportRefusal, readPdfRefusal } from "./add-source-intake.ts";
import { ResearchRequestError } from "./research-library-data.ts";
import { sourceRowData } from "./source-row-data.ts";
import {
  sourceRowMediaTarget,
  readSourceRowMedia,
} from "./source-row-pictures.ts";

const sha = "a".repeat(64);
const status = PdfPreparationStatusSchema.parse({
  documentSha256: sha,
  ready: 1,
  skipped: 0,
  failed: 1,
  open: false,
  stalled: false,
  thumbnailSha256: sha,
  pages: [
    { page: 1, state: "ready-text", label: "i" },
    { page: 2, state: "failed", label: null },
  ],
});
const projectId = "00000000-0000-4000-8000-000000000001";
const source = LibrarySourceSchema.parse({
  projectId,
  id: "00000000-0000-4000-8000-000000000002",
  kind: "pdf",
  version: 1,
  bibliography: {},
  details: { pageCount: 2 },
});

it("uses durable progress and offers per-page repair only to writers", () => {
  const props = {
    status,
    busy: false,
    error: undefined,
    showStalled: false,
    onAction: () => {},
    onKeepWaiting: () => {},
  };
  const editor = renderToStaticMarkup(
    <PdfPreparationPanel {...props} canWrite />,
  );
  expect(editor).toContain("PDF page 2 couldn’t be prepared");
  expect(editor).toContain("Open without page 2");
  expect(editor).toContain('aria-valuenow="1"');
  const viewer = renderToStaticMarkup(
    <PdfPreparationPanel {...props} canWrite={false} />,
  );
  expect(viewer).not.toContain("Open without");
  expect(viewer).not.toContain("Try again");
  expect(pdfPreparationPoll.while(status)).toBe(true);
  expect(
    pdfPreparationPoll.while({ ...status, open: true, failed: 0, ready: 2 }),
  ).toBe(false);
});

it("reads only the scoped preparation and displays its real thumbnail and status", async () => {
  const target = sourceRowMediaTarget(projectId, source)!;
  const data = await readSourceRowMedia(
    async (path) => {
      expect(path).toBe(
        `/api/projects/${projectId}/pdfs/${source.id}/preparation`,
      );
      return new Response(JSON.stringify(status));
    },
    target,
    new AbortController().signal,
  );
  expect(data.picturePath).toBe(
    `/api/projects/${projectId}/pdfs/${source.id}/thumbnail`,
  );
  expect(data.pictureRevision).toBe(sha);
  expect(
    sourceRowData(source, "Report", [], undefined, {
      pdfPreparation: data.pdfPreparation,
    }).status,
  ).toEqual({ text: "Couldn’t prepare", tone: "err" });
  expect(
    sourceRowData(source, "Report", [], undefined, {
      pdfPreparation: {
        ...status,
        failed: 0,
        ready: 2,
        open: true,
        pages: status.pages.map((p) => ({ ...p, state: "ready-no-text" })),
      },
    }).status.text,
  ).toBe("Scanned · no text");
});

it("offers specific safe next steps for the five PDF refusal classes", () => {
  for (const [status, code, message, wanted] of [
    [
      422,
      "invalid_pdf",
      "Password-protected PDFs cannot be imported.",
      "Remove the password",
    ],
    [
      422,
      "invalid_pdf",
      "This PDF is damaged or could not be read.",
      "Save it again from where it came from",
    ],
    [422, "invalid_pdf", "Choose a PDF with 1 to 1,000 pages.", "1,000 pages"],
    [
      413,
      "pdf_request_failed",
      "The PDF exceeds the 20 MiB limit.",
      "VERA takes PDFs up to 20 MB",
    ],
    [422, "pdf_request_failed", "Choose a valid PDF file.", "not a PDF"],
  ] as const)
    expect(
      pdfImportRefusal(new ResearchRequestError(status, message, code)),
    ).toContain(wanted);
  expect(
    pdfImportRefusal(new ResearchRequestError(403, "Forbidden")),
  ).toBeUndefined();
  // The card splits each into what is wrong and what to do.
  expect(
    readPdfRefusal(
      "This PDF is password-protected. Remove the password and add it again.",
    ),
  ).toEqual({
    title: "This PDF is password-protected",
    advice: "Remove the password and add it again.",
    notPdf: false,
  });
  expect(readPdfRefusal("This is not a PDF. Edit the link.")?.notPdf).toBe(
    true,
  );
  expect(readPdfRefusal("The page could not be added.")).toBeUndefined();
});
