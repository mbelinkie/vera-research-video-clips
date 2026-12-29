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

/** A mailbox link is already proven by the locked catalog claim. This adapter
 * is distinct from #875; it accepts only this new invitation's immutable
 * provider marker, and never resets a confirmed account. */
export function cognitoEnrollmentAdmission(
  issuer: string,
  transport: RegistrationCognitoTransport & {
    adminSetUserPassword(input: {
      Username: string;
      Password: string;
      Permanent: true;
    }): Promise<void>;
  },
): import("./project-enrollment-routes.ts").EnrollmentAdmission {
  const conflict = () =>
    Object.assign(new Error("Invitation account is unavailable."), {
      statusCode: 409,
    });
  const exact = (
    candidate: CognitoAccount | undefined,
    requestId: string,
    email: string,
  ) => {
    const attr = (name: string) =>
      candidate?.UserAttributes?.find((a) => a.Name === name)?.Value;
    const sub = attr("sub");
    if (
      candidate?.Enabled !== true ||
      attr("nickname") !== requestId ||
      attr("email") !== email ||
      attr("email_verified") !== "true" ||
      !z.uuid().safeParse(sub).success
    )
      throw conflict();
    return `cognito:${issuer}#${sub}`;
  };
  return {
    async provision({ requestId, email, displayName }) {
      z.uuid().parse(requestId);
      let account = await transport.adminGetUser(email);
      if (!account) {
        try {
          await transport.adminCreateUser({
            Username: email,
            MessageAction: "SUPPRESS",
            UserAttributes: [
              { Name: "email", Value: email },
              { Name: "email_verified", Value: "true" },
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
      // No confirmed identity can be adopted merely by matching a marker.
      if (account?.UserStatus !== "FORCE_CHANGE_PASSWORD") throw conflict();
      return { subject: exact(account, requestId, email) };
    },
    async complete({ requestId, email, subject, password }) {
      z.uuid().parse(requestId);
      const account = await transport.adminGetUser(email);
      if (exact(account, requestId, email) !== subject) throw conflict();
      if (account?.UserStatus === "FORCE_CHANGE_PASSWORD") {
        try {
          await transport.adminSetUserPassword({
            Username: email,
            Password: password,
            Permanent: true,
          });
        } catch {
          // Lost success is distinguishable using the durable exact subject.
          // Never issue another password reset for an already confirmed user.
          const after = await transport.adminGetUser(email);
          if (
            exact(after, requestId, email) !== subject ||
            after?.UserStatus !== "CONFIRMED"
          )
            throw Object.assign(
              new Error(
                "Could not set the password. Check the requirements and try again.",
              ),
              { statusCode: 400 },
            );
        }
      } else if (account?.UserStatus !== "CONFIRMED") throw conflict();
      const confirmed = await transport.adminGetUser(email);
      if (
        exact(confirmed, requestId, email) !== subject ||
        confirmed?.UserStatus !== "CONFIRMED"
      )
        throw conflict();
    },
  };
}
