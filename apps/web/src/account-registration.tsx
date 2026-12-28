import { useEffect, useState, type FormEvent } from "react";

/** Failure, an unexpected response, or an unavailable server all mean off. */
export function useAccountRegistrationEnabled() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/cloud-api/auth/registration-capability", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.ok && !controller.signal.aborted) {
          const value = await response.json();
          if (!controller.signal.aborted) setEnabled(value?.enabled === true);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return enabled;
}

export function AccountRegistrationPage() {
  const enabled = useAccountRegistrationEnabled();
  const [state, setState] = useState<"form" | "sending" | "sent" | "failed">(
    "form",
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enabled || state === "sending") return;
    const fields = new FormData(event.currentTarget);
    setState("sending");
    try {
      const response = await fetch("/cloud-api/auth/account-request", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName: fields.get("displayName"),
          email: fields.get("email"),
          note: fields.get("note"),
        }),
      });
      if (!response.ok) throw new Error("Request unavailable");
      setState("sent");
    } catch {
      setState("failed");
    }
  }
  return (
    <main className="discord-signin">
      <div className="discord-signin-card">
        <h1>Ask for a VERA account</h1>
        {!enabled ? (
          <p>Account registration is unavailable.</p>
        ) : state === "sent" ? (
          <div role="status">
            <h2>Thank you.</h2>
            <p>Check your email for what to do next.</p>
          </div>
        ) : (
          <form onSubmit={(event) => void submit(event)}>
            <p>
              <label>
                Your name{" "}
                <input
                  name="displayName"
                  autoComplete="name"
                  required
                  maxLength={160}
                />
              </label>
            </p>
            <p>
              <label>
                Email{" "}
                <input
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  maxLength={254}
                />
              </label>
            </p>
            <p>
              <label>
                What are you working on? (optional)
                <textarea name="note" maxLength={2000} />
              </label>
            </p>
            <button type="submit" disabled={state === "sending"}>
              {state === "sending" ? "Sending…" : "Ask for an account"}
            </button>
            {state === "failed" && (
              <p role="alert">Couldn't send your request. Please try again.</p>
            )}
          </form>
        )}
        <p>
          <a href="/">Back to sign in</a>
        </p>
      </div>
    </main>
  );
}

export function ChooseRegistrationPasswordPage() {
  const enabled = useAccountRegistrationEnabled();
  const [token] = useState(() => location.hash.slice(1));
  const [state, setState] = useState<
    "form" | "sending" | "done" | "expired" | "failed"
  >(/^[A-Za-z0-9_-]{43}$/u.test(token) ? "form" : "expired");
  useEffect(() => {
    if (location.hash)
      history.replaceState(null, "", location.pathname + location.search);
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enabled || state === "sending") return;
    const fields = new FormData(event.currentTarget);
    setState("sending");
    try {
      const response = await fetch(
        "/cloud-api/auth/choose-registration-password",
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, password: fields.get("password") }),
        },
      );
      setState(
        response.ok ? "done" : response.status === 410 ? "expired" : "failed",
      );
    } catch {
      setState("failed");
    }
  }
  return (
    <main className="discord-signin">
      <div className="discord-signin-card">
        <h1>Choose your VERA password</h1>
        {!enabled ? (
          <p>Account registration is unavailable.</p>
        ) : state === "done" ? (
          <p role="status">
            Your password is ready. <a href="/">Sign in to VERA</a>.
          </p>
        ) : state === "expired" ? (
          <p role="alert">
            This password link has expired or was already used. Ask the VERA
            administrator for help.
          </p>
        ) : (
          <form onSubmit={(event) => void submit(event)}>
            <label>
              New password{" "}
              <input
                type="password"
                name="password"
                required
                minLength={8}
                maxLength={256}
                autoComplete="new-password"
              />
            </label>
            <button type="submit" disabled={state === "sending"}>
              Choose password
            </button>
            {state === "failed" && (
              <p role="alert">
                Could not set your password. Check the requirements and try
                again.
              </p>
            )}
          </form>
        )}
      </div>
    </main>
  );
}

export function useRegistrationFirstVisit(csrf: string | undefined) {
  const enabled = useAccountRegistrationEnabled();
  const [visit, setVisit] = useState<string>();
  useEffect(() => {
    if (!csrf || !enabled) return;
    const controller = new AbortController();
    void fetch("/cloud-api/api/account-registration/first-visit", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (
          response.ok &&
          (await response.json())?.registered === true &&
          !controller.signal.aborted
        )
          setVisit(csrf);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [csrf, enabled]);
  return {
    firstVisit: Boolean(enabled && csrf && visit === csrf),
    async finish() {
      if (!csrf || !enabled) return;
      const response = await fetch(
        "/cloud-api/api/account-registration/first-visit",
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "x-vera-csrf": csrf },
        },
      );
      if (!response.ok) throw new Error("Couldn't finish setup. Try again.");
      setVisit((current) => (current === csrf ? undefined : current));
    },
  };
}

export function RegistrationWelcome({ finish }: { finish(): Promise<void> }) {
  const [instructions, setInstructions] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <section className="session-panel registration-welcome">
      <h1>Welcome to VERA</h1>
      <p>Connect Chrome to save your research straight into your projects.</p>
      <button type="button" onClick={() => setInstructions(true)}>
        Connect Chrome
      </button>
      {instructions && (
        <p>
          Open the VERA extension in Chrome, choose I have an account or
          Connect, and enter the eight-digit code in the VERA window it opens.
          Pin VERA in Chrome’s toolbar to keep it handy.
        </p>
      )}
      <button
        type="button"
        onClick={() => void finish().catch(() => setFailed(true))}
      >
        Continue to VERA
      </button>
      {failed && <p role="alert">Couldn't finish setup. Try again.</p>}
    </section>
  );
}
