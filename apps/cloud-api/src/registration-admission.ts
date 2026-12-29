import { z } from "zod";
import type { RegistrationAdmission } from "./account-registration-routes.ts";

type Attribute = { Name: string; Value: string };
type CognitoAccount = {
  Enabled?: boolean;
  UserStatus?: string;
  UserAttributes?: Attribute[];
};

/** Private transport; intentionally not constructed by the public API. */
export interface RegistrationCognitoTransport {
  adminGetUser(username: string): Promise<CognitoAccount | undefined>;
  adminCreateUser(input: {
    Username: string;
    MessageAction: "SUPPRESS";
    UserAttributes: Attribute[];
  }): Promise<void>;
}

export function cognitoRegistrationAdmission(
  issuer: string,
  transport: RegistrationCognitoTransport,
): RegistrationAdmission {
  const conflict = () =>
    Object.assign(
      new Error("Account identity is not available for registration."),
      {
        statusCode: 409,
        code: "registration_conflict",
      },
    );
  return {
    async provision({ requestId, email, displayName }) {
      z.uuid().parse(requestId);
      let account = await transport.adminGetUser(email);
      if (!account) {
        // Never resend an invitation or overwrite an existing username.
        // A timeout after creation is reconciled on the next attempt.
        try {
          await transport.adminCreateUser({
            Username: email,
            MessageAction: "SUPPRESS",
            UserAttributes: [
              { Name: "email", Value: email },
              { Name: "name", Value: displayName },
              { Name: "nickname", Value: requestId },
            ],
          });
        } catch (error) {
          account = await transport.adminGetUser(email);
          if (!account) throw error;
        }
        account ??= await transport.adminGetUser(email);
      }
      const attribute = (name: string) =>
        account?.UserAttributes?.find((a) => a.Name === name)?.Value;
      const subject = attribute("sub");
      if (
        account?.Enabled !== true ||
        account.UserStatus !== "FORCE_CHANGE_PASSWORD" ||
        attribute("nickname") !== requestId ||
        attribute("email") !== email ||
        !z.uuid().safeParse(subject).success
      )
        throw conflict();
      return { subject: `cognito:${issuer}#${subject}` };
    },
  };
}

export function cognitoRegistrationPassword(
  issuer: string,
  transport: RegistrationCognitoTransport & {
    adminSetUserPassword(input: {
      Username: string;
      Password: string;
      Permanent: true;
    }): Promise<void>;
  },
): import("./registration-mail.ts").RegistrationPassword {
  return {
    async setPassword({ requestId, subject, email, password }) {
      const account = await transport.adminGetUser(email);
      const attribute = (name: string) =>
        account?.UserAttributes?.find((a) => a.Name === name)?.Value;
      if (
        account?.Enabled !== true ||
        account.UserStatus !== "FORCE_CHANGE_PASSWORD" ||
        attribute("nickname") !== requestId ||
        attribute("email") !== email ||
        subject !== `cognito:${issuer}#${attribute("sub")}`
      )
        throw Object.assign(
          new Error("This password link is no longer usable."),
          { statusCode: 410 },
        );
      try {
        await transport.adminSetUserPassword({
          Username: email,
          Password: password,
          Permanent: true,
        });
      } catch {
        throw Object.assign(
          new Error(
            "Could not set the password. Check the requirements and try again.",
          ),
          { statusCode: 400 },
        );
      }
    },
  };
}
