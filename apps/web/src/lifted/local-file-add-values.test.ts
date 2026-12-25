import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { AddSourceActions } from "../add-source-dialog.tsx";
import { LiftedLocalFileAdd } from "./local-file-add.generated.tsx";
import { localFileAddValues } from "./local-file-add-values.ts";

function panel(canWrite: boolean, busy: boolean) {
  const launch = vi.fn();
  const picker = createElement(AddSourceActions, {
    kind: "file",
    canWrite,
    busy,
    pilot: false,
    canChooseFile: true,
    launch,
  });
  const values = localFileAddValues(picker);
  const html = renderToStaticMarkup(createElement(LiftedLocalFileAdd, values));
  expect(launch).not.toHaveBeenCalled();
  expect(values.picker).toBe(picker);
  return html;
}

it("renders the guarded native picker, not the design's fixture choices", () => {
  const html = panel(true, false);
  expect(html).toContain('role="group" aria-label="Choose a file on this Mac"');
  expect(html).toContain('<button type="button">File from this Mac</button>');
  expect(html).toContain("native picker");
  expect(html).toContain("The original stays on this Mac and isn’t uploaded.");
  expect(html).toContain("available shared previews");
  expect(html).not.toContain("fixture picker");
  expect(html).not.toContain('role="radio"');
  expect(html).not.toContain('role="radiogroup"');
  expect(html).not.toContain("can’t play it");
  expect(html).not.toContain("File copy or preview");
  expect(html).not.toContain(
    "Registering originals by reference is unavailable in the pilot.",
  );
  expect(html).not.toContain("Checking selected file");
  expect(html).not.toContain('type="file"');
});

it.each([
  [false, false],
  [true, true],
  [false, true],
])("preserves disabled picker (canWrite=%s, busy=%s)", (canWrite, busy) => {
  expect(panel(canWrite, busy)).toContain(
    `<button type="button" disabled="" aria-description="${canWrite ? "Wait for the current operation to finish." : "Read-only — you cannot change this project."}">File from this Mac</button>`,
  );
});

it("displays only the chosen safe basename alongside the native picker", () => {
  const picker = createElement("button", null, "File from this Mac");
  const html = renderToStaticMarkup(
    createElement(
      LiftedLocalFileAdd,
      localFileAddValues(picker, "Interview & take.wav"),
    ),
  );
  expect(html).toContain("Selected: Interview &amp; take.wav");
  expect(html).not.toContain('role="radio"');
});
