import type { ProjectInvitation } from "@research-video/contracts";

/** Asks the server for names; an older installed app gets the old answer. */
export const INVITATION_NAMES = "?names=1";
/** Existing clients requesting names=1 still expect the old strict shape. */
export const MANAGED_INVITATION_NAMES = "?names=1&inviteeNames=1";

/** The handle an account is given when its owner chose none. */
const isInternalCode = (handle: string) => /^user_[0-9a-f]{20}$/u.test(handle);

/** Who was invited: typed email, authorized name, or legacy handle. */
export function invitedName({ invitedEmail, invitee }: ProjectInvitation) {
  return (
    invitedEmail ??
    invitee.displayName ??
    (isInternalCode(invitee.handle)
      ? "Email unavailable"
      : `@${invitee.handle}`)
  );
}

/** Who sent the invitation, for the person invited. */
export function inviterName({ inviter }: ProjectInvitation) {
  return (
    inviter.displayName ??
    (isInternalCode(inviter.handle) ? "a Producer" : `@${inviter.handle}`)
  );
}

/** "3 Dec", or "Today 10:24" on the day itself, in the reader's own time. */
function invitedWhen(createdAt: string, now: Date) {
  const at = new Date(createdAt);
  return at.toDateString() === now.toDateString()
    ? "Today " +
        at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : `${at.getDate()} ${at.toLocaleString("en-GB", { month: "short" })}`;
}

/** The second line of a pending invitation, for the Producers managing it.
 * The inviter's name comes from the members they can already see. */
export function invitedByLine(
  invitation: ProjectInvitation,
  members: readonly { userId: string; displayName: string }[],
  now = new Date(),
) {
  const inviter = members.find((m) => m.userId === invitation.inviter.id);
  return `Invited by ${inviter?.displayName ?? inviterName(invitation)} · ${invitedWhen(invitation.createdAt, now)}`;
}
