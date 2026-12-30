// Tests only (#1256): the host an opening runs on, without the services. On its
// own, because every process that is killed has to load it first.
import type { HostSettings } from "../operations.ts";
import type { SharedSettings } from "../shared-config.ts";
import type { SharedHostContext, StagedPair } from "../shared-host.ts";
import type { ReleaseDigests } from "../shared-release.ts";

export type OpeningConfig = {
  authoringHome: string;
  settings: HostSettings;
  shared: SharedSettings;
  database: string;
  pictures: string;
  staged: StagedPair;
  approved: ReleaseDigests;
};

/** launchd with nothing loaded: which jobs were asked for is what matters. */
export const hostFor = (
  config: OpeningConfig,
  seen: string[] = [],
): SharedHostContext => ({
  authoringHome: config.authoringHome,
  settings: config.settings,
  shared: config.shared,
  launchd: {
    loaded: () => Promise.resolve(false),
    load: (job) => void seen.push("load " + job) as never,
    unload: () => Promise.resolve(),
    setEnabled: (job, on) => void (on && seen.push("enable " + job)) as never,
  },
  writePlists: () => Promise.resolve(),
  waitForApi: () => Promise.resolve(),
  log: (line) => void seen.push(line),
});
