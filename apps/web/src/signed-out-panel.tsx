import React from "react";

export function SignedOutPanel({
  ownerEntry,
  returnTo,
}: {
  ownerEntry: boolean;
  returnTo: string;
}) {
  if (ownerEntry)
    return <p>Your session ended. Reopen VERA Research from the launcher.</p>;
  return (
    <>
      <p>
        Sign in using your administrator-invited Cognito account. There is no
        public signup.
      </p>
      <a
        href={`/cloud-api/auth/login?returnTo=${encodeURIComponent(returnTo)}`}
      >
        Sign in
      </a>
    </>
  );
}
