import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  loadDesktopLaunchProfile,
  loadDesktopRuntimeConfiguration,
} from "./runtime-config.ts";
import { approvedWhisperModelPin } from "./release-config.ts";

const directories = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...directories].map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  directories.clear();
});

describe("desktop runtime configuration", () => {
  it("keeps approved model setup available without cloud identity values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rvc-desktop-config-"));
    directories.add(directory);
    await expect(
      loadDesktopRuntimeConfiguration(directory, {}),
    ).resolves.toEqual(localOnlyConfiguration());
  });

  it("loads only a strict HTTPS public-client configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rvc-desktop-config-"));
    directories.add(directory);
    await writeFile(
      join(directory, "desktop-config.json"),
      JSON.stringify({
        publicApiOrigin: "https://api.example.test",
        cognitoAuthority: "https://login.example.test",
        cognitoClientId: "public-client",
        whisperModelPin: approvedWhisperModelPin,
      }),
      { mode: 0o600 },
    );
    await expect(
      loadDesktopRuntimeConfiguration(directory, {}),
    ).resolves.toMatchObject({ cognitoClientId: "public-client" });
  });

  it("uses a bundled public-client configuration when no user override exists", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rvc-desktop-config-"));
    directories.add(directory);
    const bundledPath = join(directory, "bundled-desktop-config.json");
    await writeFile(
      bundledPath,
      JSON.stringify({
        publicApiOrigin: "https://api.example.test",
        cognitoAuthority: "https://login.example.test",
        cognitoClientId: "bundled-public-client",
        whisperModelPin: approvedWhisperModelPin,
      }),
      { mode: 0o600 },
    );

    await expect(
      loadDesktopRuntimeConfiguration(
        join(directory, "user-data"),
        {},
        bundledPath,
      ),
    ).resolves.toMatchObject({ cognitoClientId: "bundled-public-client" });
  });

  it("rejects a syntactically valid but unapproved model override", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rvc-desktop-config-"));
    directories.add(directory);
    await writeFile(
      join(directory, "desktop-config.json"),
      JSON.stringify({
        publicApiOrigin: "https://api.example.test",
        cognitoAuthority: "https://login.example.test",
        cognitoClientId: "public-client",
        whisperModelPin: {
          name: "fixture-model",
          url: "https://models.example.test/fixture.bin",
          byteSize: 4,
          sha256: "a".repeat(64),
        },
      }),
      { mode: 0o600 },
    );
    await expect(
      loadDesktopRuntimeConfiguration(directory, {}),
    ).resolves.toEqual(localOnlyConfiguration());
  });

  it("fails closed for a non-HTTPS model pin", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rvc-desktop-config-"));
    directories.add(directory);
    await writeFile(
      join(directory, "desktop-config.json"),
      JSON.stringify({
        publicApiOrigin: "https://api.example.test",
        cognitoAuthority: "https://login.example.test",
        cognitoClientId: "public-client",
        whisperModelPin: {
          name: "fixture-model",
          url: "http://models.example.test/fixture.bin",
          byteSize: 4,
          sha256: "a".repeat(64),
        },
      }),
      { mode: 0o600 },
    );
    await expect(
      loadDesktopRuntimeConfiguration(directory, {}),
    ).resolves.toEqual(localOnlyConfiguration());
  });

  it("fails closed for absent or partial model metadata in file configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rvc-desktop-config-"));
    directories.add(directory);
    const path = join(directory, "desktop-config.json");
    const cloud = {
      publicApiOrigin: "https://api.example.test",
      cognitoAuthority: "https://login.example.test",
      cognitoClientId: "public-client",
    };
    await writeFile(path, JSON.stringify(cloud), { mode: 0o600 });
    await expect(
      loadDesktopRuntimeConfiguration(directory, {}),
    ).resolves.toEqual(localOnlyConfiguration());
    await writeFile(
      path,
      JSON.stringify({
        ...cloud,
        whisperModelPin: { name: "partial", byteSize: 1 },
      }),
      { mode: 0o600 },
    );
    await expect(
      loadDesktopRuntimeConfiguration(directory, {}),
    ).resolves.toEqual(localOnlyConfiguration());
  });

  it("keeps the approved release model immutable, complete, and SHA-256 pinned", () => {
    expect(approvedWhisperModelPin).toEqual({
      name: "Whisper large-v3-turbo",
      url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin",
      byteSize: 1_624_555_275,
      sha256:
        "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
    });
  });
});

function localOnlyConfiguration() {
  return {
    whisperModelPin: approvedWhisperModelPin,
    localModelCatalogTrustRoots: {},
    argosRuntimeVersions: ["1.9"],
  };
}

describe("desktop launch profile", () => {
  it("preserves the native profile when neither owner setting is supplied", async () => {
    await expect(loadDesktopLaunchProfile({})).resolves.toEqual({
      kind: "native",
    });
  });

  it("fails closed for explicitly incomplete or invalid owner settings", async () => {
    const origin = "http://127.0.0.1:42317";
    for (const environment of [
      { VERA_DESKTOP_OWNER_ORIGIN: origin },
      { VERA_DESKTOP_OWNER_HOME: "/missing" },
      { VERA_DESKTOP_OWNER_ORIGIN: "", VERA_DESKTOP_OWNER_HOME: "" },
      {
        VERA_DESKTOP_OWNER_ORIGIN: "https://example.invalid",
        VERA_DESKTOP_OWNER_HOME: "/missing",
      },
      {
        VERA_DESKTOP_OWNER_ORIGIN: origin,
        VERA_DESKTOP_OWNER_HOME: "/missing",
      },
    ]) {
      await expect(loadDesktopLaunchProfile(environment)).rejects.toThrow();
    }
  });

  it("selects owner only with a valid private launcher, independently of native cloud config", async () => {
    const home = await realpath(
      await mkdtemp(join(tmpdir(), "vera-owner-config-")),
    );
    directories.add(home);
    await chmod(home, 0o700);
    await writeFile(join(home, "VERA Research.html"), "synthetic", {
      mode: 0o600,
    });
    const environment = {
      VERA_DESKTOP_OWNER_ORIGIN: "http://127.0.0.1:42317",
      VERA_DESKTOP_OWNER_HOME: home,
    };
    await expect(loadDesktopLaunchProfile(environment)).resolves.toMatchObject({
      kind: "owner",
      origin: environment.VERA_DESKTOP_OWNER_ORIGIN,
    });
    await expect(
      loadDesktopRuntimeConfiguration(home, environment),
    ).resolves.toEqual(localOnlyConfiguration());
  });
});
