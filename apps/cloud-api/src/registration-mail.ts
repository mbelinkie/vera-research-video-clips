import type { AuthenticatedActor } from "@research-video/contracts";
import type { AccountRegistrationRequests } from "@research-video/catalog";

export interface RegistrationPassword {
  setPassword(input: {
    requestId: string;
    subject: string;
    email: string;
    password: string;
  }): Promise<void>;
}
export interface RegistrationMail {
  send(message: {
    id: string;
    to: string;
    subject: string;
    text: string;
  }): Promise<void>;
}

/** SMTP proved non-acceptance when retryable is true. */
export class RegistrationMailFailure extends Error {
  constructor(readonly retryable: boolean) {
    super(
      retryable
        ? "Could not send VERA email."
        : "VERA email delivery could not be confirmed.",
    );
  }
}

const ROLE = {
  administrator: "a Producer",
  editor: "an Editor",
  researcher: "a Researcher",
  viewer: "a Viewer",
} as const;

/** Drain due mail without running SMTP inside a database transaction. */
export async function deliverRegistrationMail(
  requests: AccountRegistrationRequests,
  owner: AuthenticatedActor,
  ownerEmail: string | null,
  ownerName: string,
  origin: string,
  mail: RegistrationMail,
  signal?: AbortSignal,
) {
  for (const pending of await requests.pendingMail(owner)) {
    if (signal?.aborted) return;
    const { id, email } = pending;
    const send = async (message: Parameters<RegistrationMail["send"]>[0]) => {
      try {
        await mail.send(message);
        return "sent";
      } catch (error) {
        return error instanceof RegistrationMailFailure && error.retryable
          ? "retry"
          : "unknown";
      }
    };
    if (pending.kind === "acknowledgement") {
      await requests.deliverMail(owner, pending, () =>
        send({
          id,
          to: email,
          subject: "Your VERA account request",
          text: [
            "Someone asked for a VERA account with this email address.",
            "If you already have an account, sign in at " +
              new URL("/", origin) +
              ". If you forgot your password, you can reset it there.",
            "If you don’t have one yet, there’s nothing to do until we email you a link to choose your password.",
            "If this wasn’t you, ignore this email.",
          ].join("\n\n"),
        }),
      );
      continue;
    }
    const request = await requests.get(owner, pending.request_id!);
    if (pending.kind === "owner_alert") {
      const who = `${request.displayName} (${request.email})`;
      await requests.deliverMail(owner, pending, () =>
        ownerEmail
          ? send({
              id,
              to: ownerEmail,
              subject: `${request.displayName} is asking for a VERA account`,
              text: [
                request.note
                  ? `${who} is working on:\n\n“${request.note}”`
                  : `${who} is asking for an account.`,
                "Review the request: " +
                  new URL("/?account-review=" + request.id, origin),
              ].join("\n\n"),
            })
          : Promise.resolve("retry"),
      );
      continue;
    }
    const projects = await requests.projects(owner);
    const added = request.approval!.projects.map(
      ({ projectId, role }) =>
        `${projects.find(({ id }) => id === projectId)?.name ?? "a project"} as ${ROLE[role]}`,
    );
    await requests.deliverMail(owner, pending, (token) => {
      const link = new URL("/?choose-registration-password", origin);
      link.hash = token!;
      return send({
        id,
        to: email,
        subject: "Your VERA account is ready",
        text: [
          `Hi ${request.displayName.split(/\s+/u)[0]},`,
          "Welcome to VERA. " +
            (added.length
              ? `${ownerName} added you to ${new Intl.ListFormat("en").format(added)}.`
              : `${ownerName} approved your account.`) +
            (request.approval!.canStartProjects
              ? " You can start your own projects."
              : ""),
          "Choose a password and you can start: " + link.href,
          "This link works for 7 days. If it runs out, ask for an account again with this email address to get a new one: " +
            new URL("/?account-request", origin),
        ].join("\n\n"),
      });
    });
  }
}
