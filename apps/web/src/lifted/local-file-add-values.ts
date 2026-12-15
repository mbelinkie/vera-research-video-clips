import { createElement, Fragment, type ReactNode } from "react";

import type { LiftedLocalFileAddProps } from "./local-file-add.generated.tsx";

/** The desktop panel receives the existing guarded native picker action, not file fixtures. */
export function localFileAddValues(
  picker: ReactNode,
  selectedName?: string,
): LiftedLocalFileAddProps {
  return {
    addIsFileDesk: true,
    picker: selectedName
      ? createElement(
          Fragment,
          null,
          picker,
          createElement(
            "span",
            {
              style: {
                overflowWrap: "anywhere",
                font: "600 12px/1.4 Inter,sans-serif",
                color: "#e7e4dd",
              },
            },
            "Selected: ",
            selectedName,
          ),
        )
      : picker,
    pickerLabel: "· native picker",
    sharingNote:
      "The original stays on this Mac and isn’t uploaded. Teammates can see the record and available shared previews.",
  };
}
