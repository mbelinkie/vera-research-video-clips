// #287: Research's start command in shared mode. Only the Mac host runs it; the
// ordinary command cannot select shared mode, and this one cannot run without it.
import { loadConfig } from "@research-video/config";
import type { SharedResearchInfrastructure } from "../../../scripts/pilot-host/shared-research-runtime.ts";
import { drainProbe } from "../../../scripts/pilot-host/testing/mac-check-drain.ts";
import { checkEnvironment } from "../../../scripts/pilot-host/testing/mac-check-safety.ts";
import { startSharedCloudApi } from "./runtime.ts";

if (process.argv[2] !== "--check") {
  const infrastructure = JSON.parse(
    process.env.VERA_SHARED_INFRASTRUCTURE ?? "null",
  ) as SharedResearchInfrastructure | null;
  if (!infrastructure)
    throw new Error("The pilot host starts this command; use `pilot start`.");
  delete process.env.VERA_SHARED_INFRASTRUCTURE;
  const check = checkEnvironment();
  await startSharedCloudApi(
    loadConfig(),
    infrastructure,
    check && drainProbe(check.root),
  );
}
