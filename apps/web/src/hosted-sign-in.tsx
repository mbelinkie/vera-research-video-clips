import { lazy, Suspense } from "react";
import type { LiftedVeraSigninProps } from "./lifted/vera-signin.generated.tsx";
import { LiftedVeraSignin } from "./lifted/vera-signin.generated.tsx";
import "./hosted-sign-in.css";

const DiscordSignInScreen = lazy(() =>
  import("./discord-sign-in-screen.tsx").then(({ DiscordSignInScreen }) => ({
    default: DiscordSignInScreen,
  })),
);

export function HostedSignIn({
  values,
  onDiscord,
  notice,
}: {
  values: LiftedVeraSigninProps;
  onDiscord?: (() => void) | undefined;
  notice?: string | undefined;
}) {
  if (!onDiscord) return <LiftedVeraSignin {...values} />;
  return (
    <Suspense
      fallback={<LiftedVeraSignin {...values} siBtnOn={false} siChecking />}
    >
      <DiscordSignInScreen
        values={values}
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
