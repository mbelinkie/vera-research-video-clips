import { describe, expect, it } from "vitest";
import {
  discordFailure,
  memberContact,
  takeDiscordResult,
} from "./discord-account-values.ts";
describe("1045 Discord presentation", () => {
  it("keeps verified email first; never infers Discord from a missing email", () => {
    expect(
      memberContact(
        {
          verifiedEmail: "alice@example.test",
          discordUsername: "alice.discord",
        },
        true,
      ),
    ).toBe("alice@example.test");
    expect(
      memberContact(
        { verifiedEmail: null, discordUsername: "jordan.okafor" },
        true,
      ),
    ).toBe("jordan.okafor on Discord");
    expect(
      memberContact(
        { verifiedEmail: null, discordUsername: "renamed.discord" },
        true,
      ),
    ).toBe("renamed.discord on Discord");
    expect(memberContact({ verifiedEmail: null }, true)).toBe(
      "Verified email unavailable",
    );
    expect(
      memberContact(
        { verifiedEmail: null, discordUsername: "jordan.okafor" },
        false,
      ),
    ).toBe("");
  });
  it("allowlists provider results and retains unrelated URL state", () => {
    for (const code of [
      "discord_invalid",
      "discord_expired",
      "discord_cancelled",
      "discord_unavailable",
      "discord_link_refused",
      "discord_not_approved",
    ]) {
      expect(discordFailure(code)).toBe(code);
    }
    expect(discordFailure("constructor")).toBeUndefined();
    expect(discordFailure("<script>")).toBeUndefined();
    expect(
      takeDiscordResult(
        new URL("https://example.test/?foo=1&signin=discord_cancelled#part"),
      ),
    ).toEqual({ result: "discord_cancelled", clean: "/?foo=1#part" });
    expect(
      takeDiscordResult(new URL("https://example.test/?signin=failed")),
    ).toEqual({ clean: "/?signin=failed" });
    expect(
      takeDiscordResult(new URL("https://example.test/?signin=discord_linked")),
    ).toEqual({ result: "discord_linked", clean: "/" });
  });
});
