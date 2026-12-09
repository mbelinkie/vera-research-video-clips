import type { ReactNode } from "react";

import type { LiftedLocalFileAddProps } from "./local-file-add.generated.tsx";

/** The desktop panel receives the existing guarded native picker action, not file fixtures. */
export function localFileAddValues(picker: ReactNode): LiftedLocalFileAddProps {
  return {
    addIsFileDesk: true,
    picker,
    pickerLabel: "· native picker",
    sharingNote:
      "The original stays on this Mac and isn’t uploaded. Teammates can see the record and available shared previews.",
  };
}
