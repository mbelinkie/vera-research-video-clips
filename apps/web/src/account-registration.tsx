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
