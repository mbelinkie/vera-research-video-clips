import type { ProjectInvitation } from "@research-video/contracts";

/** Asks the server for names; an older installed app gets the old answer. */
export const INVITATION_NAMES = "?names=1";

/** The handle an account is given when its owner chose none. */
const isInternalCode = (handle: string) => /^user_[0-9a-f]{20}$/u.test(handle);

/** Who was invited: the typed email, else a handle someone chose. */
export function invitedName({ invitedEmail, invitee }: ProjectInvitation) {
  return (
    invitedEmail ??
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
