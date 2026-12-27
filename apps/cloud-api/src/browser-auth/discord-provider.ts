import { z } from "zod";

import {
  RefreshRefusedError,
  type DiscordVerifiedTokens,
  type IdentityProvider,
} from "./provider.ts";

export const DISCORD_ISSUER = "https://discord.com";
const API = `${DISCORD_ISSUER}/api/v10`;
const MAX_JSON_BYTES = 64 * 1024;
const TIMEOUT_MS = 8_000;

export type DiscordOptions = Readonly<{
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}>;

const snowflake = z
  .string()
  .refine(
    (id) =>
      /^[1-9][0-9]{0,19}$/u.test(id) &&
      (id.length < 20 || id <= "18446744073709551615"),
  );
const userSchema = z.object({
  id: snowflake,
  username: z
    .string()
    .min(1)
    .max(160)
    .refine(
      (name) => name.trim() === name && !/[\u0000-\u001f\u007f]/u.test(name),
    ),
});
const tokenString = z
  .string()
  .min(1)
  .max(16_384)
  .regex(/^[!-~]+$/u);
const tokenSchema = z.object({
  access_token: tokenString,
  refresh_token: tokenString,
  token_type: z.string().refine((type) => type.toLowerCase() === "bearer"),
  expires_in: z
    .number()
    .int()
    .positive()
    .max(31 * 86_400),
  scope: z.literal("identify"),
});

function unavailable() {
  return new Error("Discord sign-in is unavailable");
}

/** Only authenticated /users/@me output is passed here by the adapter.
 * Never read email, global_name or any other returned profile field. */
export function verifiedDiscordIdentity(payload: unknown) {
  const result = userSchema.safeParse(payload);
  if (!result.success) throw unavailable();
  const { id, username } = result.data;
  return { subject: `discord:${id}` as const, username };
}

export function discordAuthorizeUrl(input: {
  clientId: string;
  callbackUrl: string;
  state: string;
  challenge: string;
}) {
  const url = new URL(`${DISCORD_ISSUER}/oauth2/authorize`);
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.callbackUrl,
    response_type: "code",
    scope: "identify",
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

/** Cap decoded bytes as well as the advertised length; never log payloads. */
async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw unavailable();
  const reader = response.body.getReader();
  try {
    if (Number(response.headers.get("content-length")) > MAX_JSON_BYTES)
      throw unavailable();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) throw unavailable();
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw unavailable();
  } finally {
    // Cancel unread bodies on refusal/overflow; do not propagate body errors.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** The only production endpoints are fixed HTTPS Discord URLs. The optional
 * fetch/clock seams are for offline tests, never environment configuration. */
export function createDiscordProvider(
  options: DiscordOptions,
  testDependencies?: { fetcher?: typeof fetch; now?: () => number },
): IdentityProvider<DiscordVerifiedTokens> {
  const callback = new URL(options.callbackUrl);
  if (
    callback.protocol !== "https:" ||
    options.callbackUrl !==
      `${callback.origin}/cloud-api/auth/discord/callback` ||
    !/^[A-Za-z0-9_-]+$/u.test(options.clientId) ||
    !/^[A-Za-z0-9_-]+$/u.test(options.clientSecret)
  )
    throw unavailable();

  const fetcher = testDependencies?.fetcher ?? fetch;
  const now = testDependencies?.now ?? Date.now;
  const basic = `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")}`;
  async function request(url: string, init: RequestInit) {
    try {
      return await fetcher(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw unavailable();
    }
  }
  const form = (body: URLSearchParams): RequestInit => ({
    method: "POST",
    headers: {
      authorization: basic,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
  });
  async function discard(response: Response) {
    await response.body?.cancel().catch(() => undefined);
  }
  async function currentIdentity(accessToken: string) {
    const response = await request(`${API}/users/@me`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      },
    });
    if (!response.ok) {
      await discard(response);
      if (response.status === 401) throw new RefreshRefusedError();
      throw unavailable();
    }
    return verifiedDiscordIdentity(await readJson(response));
  }
  async function exchangeForm(
    params: URLSearchParams,
  ): Promise<DiscordVerifiedTokens> {
    const startedAt = now();
    const response = await request(`${API}/oauth2/token`, form(params));
    if (!response.ok) {
      if (response.status === 400) {
        const refusal = z
          .object({ error: z.string() })
          .safeParse(await readJson(response));
        if (refusal.success && refusal.data.error === "invalid_grant")
          throw new RefreshRefusedError();
      } else await discard(response);
      throw unavailable();
    }
    const result = tokenSchema.safeParse(await readJson(response));
    if (!result.success) throw unavailable();
    const tokens = result.data;
    const identity = await currentIdentity(tokens.access_token);
    const expiresAtMs = startedAt + tokens.expires_in * 1000;
    if (expiresAtMs <= now()) throw unavailable();
    return {
      provider: "discord",
      ...identity,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAtMs,
    };
  }
  return {
    authorizeUrl({ state, challenge }) {
      return discordAuthorizeUrl({
        clientId: options.clientId,
        callbackUrl: options.callbackUrl,
        state,
        challenge,
      });
    },
    logoutUrl() {
      // No invented global Discord logout endpoint.
      return `${callback.origin}/`;
    },
    exchange(code, verifier) {
      return exchangeForm(
        new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: options.callbackUrl,
        }),
      );
    },
    async refresh(refreshToken, expectedSubject) {
      const verified = await exchangeForm(
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      );
      if (verified.subject !== expectedSubject)
        throw new RefreshRefusedError("Refreshed identity changed");
      return verified;
    },
    async revoke(refreshToken) {
      const response = await request(
        `${API}/oauth2/token/revoke`,
        form(
          new URLSearchParams({
            token: refreshToken,
            token_type_hint: "refresh_token",
          }),
        ),
      );
      await discard(response);
      if (!response.ok) throw unavailable();
    },
  };
}
