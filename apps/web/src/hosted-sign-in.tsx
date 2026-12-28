import { lazy, Suspense } from "react";
import type { LiftedVeraSigninProps } from "./lifted/vera-signin.generated.tsx";
import { LiftedVeraSignin } from "./lifted/vera-signin.generated.tsx";
import "./hosted-sign-in.css";
import { useAccountRegistrationEnabled } from "./account-registration.tsx";

const DiscordSignInScreen = lazy(() =>
  import("./discord-sign-in-screen.tsx").then(({ DiscordSignInScreen }) => ({
    default: DiscordSignInScreen,
  })),
);

const INVITATION_ONLY = "Accounts are by invitation.";

export function HostedSignIn({
  values,
  onDiscord,
  notice,
}: {
  values: LiftedVeraSigninProps;
  onDiscord?: (() => void) | undefined;
  notice?: string | undefined;
}) {
  const registrationEnabled = useAccountRegistrationEnabled();
  const invitation =
    registrationEnabled &&
    values.siFootOn &&
    typeof values.siFoot === "string" &&
    values.siFoot.startsWith(INVITATION_ONLY)
      ? values.siFoot
      : undefined;
  const shownValues = invitation
    ? {
        ...values,
        siFoot: (
          <>
            {invitation.slice(INVITATION_ONLY.length).trim()}
            <span className="registration-ask">
              New to VERA? <a href="/?account-request">Ask for an account</a>
            </span>
          </>
        ),
      }
    : values;
  if (!onDiscord) return <LiftedVeraSignin {...shownValues} />;
  return (
    <Suspense
      fallback={
        <LiftedVeraSignin {...shownValues} siBtnOn={false} siChecking />
      }
    >
      <DiscordSignInScreen
        values={shownValues}
        registrationEnabled={Boolean(invitation)}
        onDiscord={onDiscord}
        notice={notice}
      />
    </Suspense>
  );
}

export function DiscordAccountNotice({ message }: { message: string }) {
  return (
    <p
      role="status"
      className="discord-account-notice discord-account-notice--signed-in"
    >
      {message}
    </p>
  );
}
