import { describe, expect, it, vi } from "vitest";

import {
  CsvImportError,
  extractCsvInputs,
  parseCsvImport,
} from "./csv-import.ts";

describe("CSV batch import", () => {
  it("selects a recognized URL column without being confused by quoted fields", async () => {
    const document = await parseCsvImport(
      'Title,YouTube URL,Notes\n"Interview, part one",https://youtu.be/ReadyVideo1,"line one\nline two"\nSecond,ReadyVideo2,duplicate stays visible\n',
    );

    expect(document).toMatchObject({
      columns: ["Title", "YouTube URL", "Notes"],
      suggestedColumnIndex: 1,
      hasHeader: true,
    });
    expect(extractCsvInputs(document, 1).inputs).toEqual([
      "https://youtu.be/ReadyVideo1",
      "ReadyVideo2",
    ]);
  });

  it("accepts a headerless one-column list and preserves duplicates for preflight", async () => {
    const document = await parseCsvImport(
      "ReadyVideo1\nReadyVideo1\n\nReadyVideo2\n",
    );

    expect(document).toMatchObject({
      columns: ["Column 1"],
      suggestedColumnIndex: 0,
      hasHeader: false,
    });
    expect(extractCsvInputs(document, 0).inputs).toEqual([
      "ReadyVideo1",
      "ReadyVideo1",
      "ReadyVideo2",
    ]);
  });

  it("fails closed on malformed CSV and oversized batches", async () => {
    await expect(parseCsvImport('URL\n"unterminated')).rejects.toThrow(
      CsvImportError,
    );
    const document = await parseCsvImport(
      [
        "URL",
        ...Array.from({ length: 501 }, (_, index) => `Video${index}`),
      ].join("\n"),
    );
    expect(() => extractCsvInputs(document, 0)).toThrow("at most 500 rows");
  });

  it("955 says what to do when the CSV reader can’t load", async () => {
    vi.doMock("papaparse", () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    try {
      await expect(parseCsvImport("URL\nReadyVideo1")).rejects.toThrow(
        "The CSV file wasn’t read. Reload the page, then choose it again.",
      );
    } finally {
      vi.doUnmock("papaparse");
    }
  });
});
