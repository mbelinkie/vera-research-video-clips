// Explicit trusted host path, not a new environment switch or public route.
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AppConfig } from "@research-video/config";
import { localAuthorityBrokerClient } from "../../packages/catalog/src/authority-broker-client.ts";
import {
  SharedAdmissionGate,
  SharedAdmissionRefusal,
  type AdmissionIdentity,
} from "./shared-admission-fence.ts";
import { SharedProcessAdmission } from "./shared-process-admission.ts";
import {
  createSharedResearchDatabase,
  verifySharedResearchStartup,
} from "./shared-research-database.ts";

export type SharedResearchInfrastructure = Readonly<{
  admissionRoot: string;
  identity: AdmissionIdentity;
  brokerSocket: string;
}>;

export async function startSharedResearchProcess(
  config: AppConfig,
  infrastructure: SharedResearchInfrastructure,
  onIdleFailure: () => void,
) {
  if (
    config.runtimeMode !== "mac-pilot" ||
    !config.pilotPgUrl ||
    !isAbsolute(infrastructure.admissionRoot) ||
    !isAbsolute(infrastructure.brokerSocket) ||
    resolve(infrastructure.brokerSocket) !== infrastructure.brokerSocket
  )
    throw new SharedAdmissionRefusal();
  const lifetime = await SharedProcessAdmission.start(
    new SharedAdmissionGate(infrastructure.admissionRoot),
    infrastructure.identity,
    "research",
  );
  const database = createSharedResearchDatabase(
    config.pilotPgUrl,
    infrastructure.identity.database,
    () => {
      lifetime.markUncertain();
      onIdleFailure();
    },
  );
  try {
    const dir = dirname(infrastructure.brokerSocket);
    const parent = await lstat(dir);
    const socket = await lstat(infrastructure.brokerSocket);
    if (
      (await realpath(dir)) !== dir ||
      !parent.isDirectory() ||
      (parent.mode & 0o777) !== 0o700 ||
      parent.uid !== process.getuid?.() ||
      !socket.isSocket() ||
      (socket.mode & 0o777) !== 0o600 ||
      socket.uid !== process.getuid?.()
    )
      throw new SharedAdmissionRefusal();
    await verifySharedResearchStartup(database);
    return {
      lifetime,
      database,
      broker: localAuthorityBrokerClient(infrastructure.brokerSocket),
    };
  } catch (error) {
    lifetime.markUncertain();
    await database.close();
    throw error;
  }
}
