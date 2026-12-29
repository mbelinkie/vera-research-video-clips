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

const ROLE = {
  administrator: "a Producer",
  editor: "an Editor",
  researcher: "a Researcher",
  viewer: "a Viewer",
} as const;

/** Private, explicitly invoked sender. No runtime scheduling or credentials. */
export async function deliverRegistrationMail(
  requests: AccountRegistrationRequests,
  owner: AuthenticatedActor,
  ownerEmail: string,
  ownerName: string,
  origin: string,
  mail: RegistrationMail,
) {
  for (const pending of await requests.pendingMail(owner)) {
    const { id, email } = pending;
    if (pending.kind === "acknowledgement") {
      await mail.send({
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
      });
      await requests.markMailSent(owner, id);
      continue;
    }
    const request = await requests.get(owner, pending.request_id!);
    if (pending.kind === "owner_alert") {
      const who = `${request.displayName} (${request.email})`;
      await mail.send({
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
      });
      await requests.markMailSent(owner, id);
      continue;
    }
    const projects = await requests.projects(owner);
    const added = request.approval!.projects.map(
      ({ projectId, role }) =>
        `${projects.find(({ id }) => id === projectId)?.name ?? "a project"} as ${ROLE[role]}`,
    );
    await requests.deliverApprovalMail(
      owner,
      request.id,
      id,
      async ({ token, deliveryId }) => {
        const link = new URL("/?choose-registration-password", origin);
        link.hash = token;
        await mail.send({
          id: deliveryId,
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
      },
    );
  }
}

/** Private drain only. The stable HMAC link prevents an ambiguous send from
 * generating a second unusable token on retry. The key is separately supplied
 * by the operator and must remain stable for live invitations. */
export async function deliverProjectEnrollmentMail(
  catalog: import("@research-video/catalog").SharedProjectCatalog,
  owner: AuthenticatedActor,
  ownerEmail: string,
  origin: string,
  mail: RegistrationMail,
  deliveryKey: Uint8Array,
) {
  if (deliveryKey.byteLength < 32)
    throw new Error("Enrollment delivery key is unavailable.");
  const { createHmac } = await import("node:crypto");
  for (const pending of await catalog.accountRegistrationRequests.pendingEnrollmentMail(
    owner,
  )) {
    const intent = pending.intent;
    const token =
      intent.kind === "invitation" || intent.kind === "email_ready"
        ? createHmac("sha256", deliveryKey)
            .update("vera-project-enrollment:" + intent.invitationId)
            .digest("base64url")
        : undefined;
    await catalog.deliverEnrollmentMail(
      owner,
      pending.id,
      token,
      async (current, secret) => {
        if (current.kind === "owner_alert") {
          await mail.send({
            id: pending.id,
            to: ownerEmail,
            subject: "New people in VERA",
            text:
              "Review enrollment: " +
              new URL("/?enrollment-review=" + current.source.id, origin).href,
          });
        } else if (current.kind === "member_granted") {
          await mail.send({
            id: pending.id,
            to: current.email,
            subject: "You've been added to a VERA project",
            text: "Sign in to VERA: " + new URL("/", origin).href,
          });
        } else {
          const link = new URL("/?enrollment", origin);
          link.hash = secret!;
          await mail.send({
            id: pending.id,
            to: current.email,
            subject:
              current.kind === "invitation"
                ? "You're invited to VERA"
                : "Your VERA invitation is approved",
            text:
              "Set up your account: " +
              link.href +
              "\n\nIf the link no longer works, ask the person who sent it for a new one.",
          });
        }
      },
    );
  }
}
