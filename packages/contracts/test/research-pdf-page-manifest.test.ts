import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import {
  readResearchPdfPageManifest,
  researchPdfPageManifestDigest,
  verifyResearchPdfPageBytes,
  verifyResearchPdfPageManifest,
  type ResearchPdfPagePinV1,
} from "../src/research-pdf-page-manifest.ts";

const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/research-pdf-page-manifest-v1.json", import.meta.url),
    "utf8",
  ),
);
const schema = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/research-pdf-page-manifest-v1.schema.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const wire = new Ajv2020({ strict: true }).compile(schema);
const pin = fixture.pin as ResearchPdfPagePinV1;
const raster = Buffer.from(fixture.rasterBytesUtf8);
const pdf = Buffer.from(fixture.pdfBytesUtf8);

it("mirrors the Timeline #1868 strict fixture and canonical digest", () => {
  expect(wire(fixture.manifest)).toBe(true);
  expect(readResearchPdfPageManifest(fixture.manifest)).toEqual(
    fixture.manifest,
  );
  expect(researchPdfPageManifestDigest(fixture.manifest)).toBe(
    pin.manifestDigest,
  );
  expect(
    researchPdfPageManifestDigest(
      Object.fromEntries(Object.entries(fixture.manifest).reverse()),
    ),
  ).toBe(pin.manifestDigest);
  expect(
    verifyResearchPdfPageBytes(fixture.manifest, pin, raster, pdf),
  ).toEqual(fixture.manifest);
});
it("refuses wrong identity, artifact, page, digest, nonuniform geometry and private metadata", () => {
  const m = fixture.manifest;
  for (const changed of [
    { ...pin, source: { ...pin.source, researchProjectId: pin.source.pageId } },
    { ...pin, source: { ...pin.source, sourceId: pin.source.pageId } },
    { ...pin, source: { ...pin.source, revision: pin.source.revision + 1 } },
    { ...pin, pageIndex: 1 },
    { ...pin, pdfArtifactId: pin.rasterArtifactId },
    { ...pin, manifestDigest: pin.pdfDigest },
  ])
    expect(() => verifyResearchPdfPageManifest(m, changed)).toThrow();
  expect(() =>
    verifyResearchPdfPageBytes(m, pin, Buffer.alloc(raster.length), pdf),
  ).toThrow();
  expect(() =>
    verifyResearchPdfPageBytes(m, pin, raster, Buffer.alloc(pdf.length)),
  ).toThrow();
  const privateField = { ...m, objectUrl: "https://example.invalid/private" };
  expect(wire(privateField)).toBe(false);
  expect(() => readResearchPdfPageManifest(privateField)).toThrow();
  expect(() =>
    readResearchPdfPageManifest({
      ...m,
      pdf: { ...m.pdf, logicalToPdf: { ...m.pdf.logicalToPdf, scaleY: 1 } },
    }),
  ).toThrow();
});
