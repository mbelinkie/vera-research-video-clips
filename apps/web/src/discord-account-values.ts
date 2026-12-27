export type DiscordContact = {
  verifiedEmail?: string | null | undefined;
  discordUsername?: string | null | undefined;
};
export function memberContact(
  member: DiscordContact,
  canManage: boolean,
): string {
  if (!canManage) return "";
  return (
    member.verifiedEmail ??
    (member.discordUsername
      ? `${member.discordUsername} on Discord`
      : "Verified email unavailable")
  );
}

const messages = {
  discord_invalid: "Discord sign-in could not be completed. Try again.",
  discord_expired: "That Discord sign-in attempt expired. Try again.",
  discord_cancelled: "Discord sign-in was cancelled.",
  discord_unavailable: "Discord sign-in is unavailable. Try again later.",
  discord_link_refused: "That Discord account could not be connected.",
  discord_not_approved: "Discord account approval is required.",
} as const;
export type DiscordFailure = keyof typeof messages;
export function discordFailure(
  value: string | null,
): DiscordFailure | undefined {
  return value !== null && Object.hasOwn(messages, value)
    ? (value as DiscordFailure)
    : undefined;
}
export function discordFailureMessage(code: DiscordFailure): string {
  return messages[code];
}
// Caller only consumes after successful session response; use board's exact
// copy in component. Keep other query parameters/hash, leave legacy failed
// handling alone. A linked marker is merely a hint to re-read own projection.
export function takeDiscordResult(address: URL): {
  result?: DiscordFailure | "discord_linked";
  clean: string;
} {
  const next = new URL(address);
  const raw = next.searchParams.get("signin");
  const result = raw === "discord_linked" ? raw : discordFailure(raw);
  if (result) next.searchParams.delete("signin");
  const clean = next.pathname + next.search + next.hash;
  return result ? { result, clean } : { clean };
}
