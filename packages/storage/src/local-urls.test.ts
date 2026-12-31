import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  InvalidLocalObjectCapability,
  LocalStagedUploadUrlIssuer,
} from "./local-urls.ts";

const baseUrl = "http://127.0.0.1:43111/";
const secret = "synthetic-fixture-signing-secret-123456";
const key = "projects/a/stills/original.png";
const otherKey = "projects/b/stills/original.png";
const start = 10_000;
const expiresAt = start + 30_000;
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const sign = (body: string) =>
  createHmac("sha256", secret).update(body).digest("base64url");
const signed = (value: unknown) => {
  const plain = typeof value === "object" && value && !Array.isArray(value);
  const body = encode(plain ? { projectId: null, ...value } : value);
  return body + "." + sign(body);
};
const tokenFrom = (url: string) => new URL(url).pathname.split("/").at(-1)!;
const issuer = () =>
  new LocalStagedUploadUrlIssuer(baseUrl, secret, () => start);

function expectRefused(
  signer: LocalStagedUploadUrlIssuer,
  token: string,
  method: "PUT" | "GET",
) {
  // Avoid printing capability material on failure.
  let caught: unknown;
  try {
    signer.verify(token, method);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(InvalidLocalObjectCapability);
  expect(caught).toMatchObject({
    statusCode: 403,
    code: "invalid_object_capability",
  });
}

describe("local signed object capabilities", () => {
  it("binds both the object and pinned version to the signature", async () => {
    const signer = issuer();
    const put = tokenFrom(
      await signer.issuePutUrl({
        objectKey: key,
        projectId: null,
        expiresInSeconds: 30,
      }),
    );
    const get = tokenFrom(
      await signer.issueGetUrl({
        objectKey: key,
        projectId: null,
        objectVersionId: "version-a",
        expiresInSeconds: 30,
      }),
    );
    expect(signer.verify(put, "PUT")).toEqual({
      method: "PUT",
      key,
      projectId: null,
      expiresAt,
    });
    expect(signer.verify(get, "GET")).toEqual({
      method: "GET",
      key,
      projectId: null,
      versionId: "version-a",
      expiresAt,
    });
    // A link says which project allowed it, or that none did; never nothing.
    const authorizing = "fca4f774-f508-4e47-ae4e-a1a508f5ce11";
    expect(
      signer.verify(
        tokenFrom(
          await signer.issuePutUrl({
            objectKey: key,
            projectId: authorizing,
            expiresInSeconds: 30,
          }),
        ),
        "PUT",
      ).projectId,
    ).toBe(authorizing);
    for (const projectId of [undefined, "", "not-a-project", 7])
      expectRefused(
        signer,
        signed({ method: "PUT", key, expiresAt, projectId }),
        "PUT",
      );
    const substitute = (token: string, payload: unknown) =>
      encode(payload) + "." + token.split(".")[1];
    expectRefused(
      signer,
      substitute(put, { method: "PUT", key: otherKey, expiresAt }),
      "PUT",
    );
    expectRefused(
      signer,
      substitute(get, {
        method: "GET",
        key: otherKey,
        versionId: "version-a",
        expiresAt,
      }),
      "GET",
    );
    expectRefused(
      signer,
      substitute(get, {
        method: "GET",
        key,
        versionId: "version-b",
        expiresAt,
      }),
      "GET",
    );
    expectRefused(signer, get, "PUT");
    expectRefused(
      new LocalStagedUploadUrlIssuer(
        baseUrl,
        "different-synthetic-signing-secret-1234",
        () => start,
      ),
      get,
      "GET",
    );
  });

  it.each([1, 900])(
    "accepts TTL %i through the last millisecond only",
    async (ttl) => {
      let clock = start;
      const signer = new LocalStagedUploadUrlIssuer(
        baseUrl,
        secret,
        () => clock,
      );
      const token = tokenFrom(
        await signer.issuePutUrl({
          objectKey: key,
          projectId: null,
          expiresInSeconds: ttl,
        }),
      );
      const expiry = start + ttl * 1000;
      expect(signer.verify(token, "PUT").expiresAt).toBe(expiry);
      clock = expiry - 1;
      expect(signer.verify(token, "PUT").key).toBe(key);
      clock = expiry;
      expectRefused(signer, token, "PUT");
    },
  );

  it.each([0, -1, 1.5, 901, NaN, Infinity])(
    "refuses invalid issuance TTL %s",
    async (ttl) => {
      await expect(
        issuer().issuePutUrl({
          objectKey: key,
          projectId: null,
          expiresInSeconds: ttl,
        }),
      ).rejects.toThrow("TTL");
    },
  );

  it.each([
    "",
    "/absolute",
    "a/../b",
    "a/./b",
    "a//b",
    "a\\b",
    "a/\0b",
    "x".repeat(1025),
  ])(
    "refuses unsafe keys at issuance and even with a valid signature (%#)",
    async (unsafe) => {
      const signer = issuer();
      await expect(
        signer.issuePutUrl({
          objectKey: unsafe,
          projectId: null,
          expiresInSeconds: 30,
        }),
      ).rejects.toThrow("Unsafe transcript object key");
      expectRefused(
        signer,
        signed({ method: "PUT", key: unsafe, expiresAt }),
        "PUT",
      );
    },
  );

  it("requires a nonempty pin at GET issuance", async () => {
    await expect(
      issuer().issueGetUrl({
        objectKey: key,
        projectId: null,
        objectVersionId: "",
        expiresInSeconds: 30,
      }),
    ).rejects.toThrow("pinned object version");
  });

  it("rejects malformed and noncanonical tokens, including equivalent base64url encodings", async () => {
    const signer = issuer();
    const token = tokenFrom(
      await signer.issuePutUrl({
        objectKey: key,
        projectId: null,
        expiresInSeconds: 30,
      }),
    );
    const [body, signature] = token.split(".") as [string, string];
    // SHA-256 encodes as 43 characters; the last character has two unused bits.
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias =
      signature.slice(0, -1) +
      alphabet[alphabet.indexOf(signature.at(-1)!) + 1];
    expect(
      Buffer.from(alias, "base64url").equals(
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    const malformedJson = Buffer.from("{").toString("base64url");
    // Choose a JSON body with unused bits, and sign its noncanonical spelling.
    const paddedValue = [0, 1, 2]
      .map((n) =>
        encode({ method: "PUT", key, expiresAt, padding: "x".repeat(n) }),
      )
      .find((b) => b.length % 4 !== 0)!;
    const bodyAlias =
      paddedValue.slice(0, -1) +
      alphabet[alphabet.indexOf(paddedValue.at(-1)!) + 1];
    expect(
      Buffer.from(bodyAlias, "base64url").equals(
        Buffer.from(paddedValue, "base64url"),
      ),
    ).toBe(true);
    for (const candidate of [
      "",
      body,
      "." + signature,
      body + ".",
      token + ".extra",
      body + "=." + signature,
      body + "." + signature + "=",
      body + "." + alias,
      bodyAlias + "." + sign(bodyAlias),
      body + ".a",
      token + " ".repeat(4097),
      malformedJson + "." + sign(malformedJson),
    ]) {
      expectRefused(signer, candidate, "PUT");
    }
  });

  it.each([
    ["missing expiry", undefined],
    ["non-numeric expiry", "forever"],
    ["numeric string expiry", String(expiresAt)],
    ["fractional expiry", expiresAt + 0.5],
    ["expired", start],
    ["beyond maximum", start + 900_001],
    ["null expiry", null],
  ])("rejects a correctly signed payload with %s", (_label, expiry) => {
    expectRefused(
      issuer(),
      signed({ method: "PUT", key, expiresAt: expiry }),
      "PUT",
    );
  });

  it.each([undefined, "", 42, true, {}, []])(
    "refuses invalid signed GET pin (%#)",
    (versionId) => {
      expectRefused(
        issuer(),
        signed({ method: "GET", key, expiresAt, versionId }),
        "GET",
      );
    },
  );

  it("rejects a signed PUT with a pin, a non-string key and a non-object payload", () => {
    const signer = issuer();
    for (const value of [
      { method: "PUT", key, expiresAt, versionId: "version-a" },
      { method: "PUT", key: 42, expiresAt },
      null,
      [],
    ])
      expectRefused(signer, signed(value), "PUT");
  });
});
