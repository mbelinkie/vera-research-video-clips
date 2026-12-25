import { isAbsolute, join, resolve } from "node:path";

export function desktopProfilePath(input: {
  appData: string;
  defaultPath: string;
  packaged: boolean;
  ownerConfigured: boolean;
  override?: string | undefined;
}): string {
  const nativePath = input.packaged
    ? join(input.appData, "Research Video Clips")
    : input.defaultPath;
  if (input.override !== undefined) {
    if (
      !isAbsolute(input.override) ||
      resolve(input.override) !== input.override
    )
      throw new Error("Invalid desktop profile path.");
    if (input.ownerConfigured && input.override === nativePath)
      throw new Error(
        "The owner profile must be separate from native Research.",
      );
    return input.override;
  }
  return input.ownerConfigured ? join(input.appData, "VERA Owner") : nativePath;
}
