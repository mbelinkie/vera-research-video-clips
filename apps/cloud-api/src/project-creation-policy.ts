import type { AppConfig } from "@research-video/config";
import { scopedSubject } from "./pilot-operations.ts";

/**
 * #944: on a hosted VERA only the VERA Administrator, and people they allow,
 * can start projects. Undefined leaves everyone free to, as on local, desktop
 * and managed-local installs. Without a usable Administrator the policy is
 * empty, which refuses everyone who hasn't been given the permission.
 */
export function hostedProjectCreationPolicy(
  config: Pick<
    AppConfig,
    "cloudAuthMode" | "cognitoIssuer" | "nodeEnv" | "runtimeMode"
  >,
  administratorSubject: string | undefined,
): { ownerSubject?: string } | undefined {
  if (config.runtimeMode === "managed-local") return undefined;
  // A production server that takes sign-in tokens directly is hosted too.
  const hosted =
    config.cloudAuthMode === "browser" ||
    (config.cloudAuthMode === "cognito" && config.nodeEnv === "production");
  if (!hosted) return undefined;
  return administratorSubject &&
    config.cognitoIssuer &&
    scopedSubject(config.cognitoIssuer, administratorSubject)
    ? { ownerSubject: administratorSubject }
    : {};
}
