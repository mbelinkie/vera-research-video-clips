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
    const id = pending.id;
    let to = pending.email;
    let subject = "Your VERA account request";
    let text =
      "Thank you for asking for a VERA account. If you already have one, sign in or reset your password. Otherwise, wait for the administrator to review your request.";
    if (pending.kind === "owner_alert") {
      to = ownerEmail;
      subject = "Someone is asking for a VERA account";
      text =
        "Review this account request: " +
        new URL("/?account-review=" + pending.request_id, origin);
    } else if (pending.kind === "approval") {
      const request = await requests.get(owner, pending.request_id!);
      const projects = await requests.projects(owner);
      const grants = request.approval!.projects.map(
        (grant) =>
          (projects.find((project) => project.id === grant.projectId)?.name ??
            "Project") +
          " — " +
          grant.role,
      );
      await requests.deliverApprovalMail(
        owner,
        request.id,
        pending.id,
        async (link) => {
          const url = new URL("/?choose-registration-password", origin);
          url.hash = link.token;
          await mail.send({
            id: link.deliveryId,
            to,
            subject: "Your VERA account is ready",
            text:
              ownerName +
              " approved your VERA account.\n" +
              grants.join("\n") +
              (request.approval!.canStartProjects
                ? "\nYou can start projects."
                : "") +
              "\nChoose your password within 7 days: " +
              url.href,
          });
        },
      );
      continue;
    }
    await mail.send({ id, to, subject, text });
    await requests.markMailSent(owner, pending.id);
  }
}
