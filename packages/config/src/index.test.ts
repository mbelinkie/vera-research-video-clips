import { describe, expect, it } from "vitest";

import { loadConfig } from "./index.ts";

describe("configuration", () => {
  it("validates the entire named Authoring list and counts distinct account IDs", () => {
    const a = "123e4567-e89b-42d3-a456-426614174000";
    const b = "123e4567-e89b-42d3-a456-426614174001";
    for (const value of [undefined, "", "  "])
      expect(loadConfig({ AUTHORING_PEOPLE: value }).authoringPeople).toEqual(
        [],
      );
    expect(
      loadConfig({ AUTHORING_PEOPLE: ` ${a.toUpperCase()}, ${b},${a} ` })
        .authoringPeople,
    ).toEqual([a, b]);
    for (const value of [
      "foo@example.com",
      `${a},bad`,
      `${a},`,
      `,${a}`,
      ",",
      "00000000-0000-4000-0000-000000000001",
    ]) {
      for (const throughTunnel of ["false", "true"]) {
        const read = () =>
          loadConfig({
            AUTHORING_PEOPLE: value,
            AUTHORING_THROUGH_TUNNEL: throughTunnel,
          });
        expect(read).toThrow(
          "AUTHORING_PEOPLE must contain only VERA account UUIDs",
        );
        try {
          read();
        } catch (error) {
          expect(String(error)).not.toContain(value);
        }
      }
    }
  });

  it("uses loopback-only local defaults", () => {
    const config = loadConfig({ NODE_ENV: "test" });

    expect(config.localAgentHost).toBe("127.0.0.1");
    expect(config.objectStoreMode).toBe("memory");
    expect(config.queueMode).toBe("memory");
    expect(config.cloudDatabaseMode).toBe("pglite");
    expect(config.cloudAuthMode).toBe("development");
    expect(config.captionProvider).toBe("disabled");
    expect(config.mediaProvider).toBe("disabled");
    expect(config.exportSourceProvider).toBe("disabled");
    expect(config.ffmpegPath).toBe("ffmpeg");
    expect(config.wordTimingPython).toBeUndefined();
    expect(config.ffprobePath).toBe("ffprobe");
    expect(config.clipExportDir).toMatch(/\/data\/exports$/u);
    expect(config.ytDlpPath).toBe("yt-dlp");
    expect(config.speechToTextProvider).toBe("disabled");
    expect(config.whisperCppPath).toBe("whisper-cli");
    expect(config.translationProvider).toBe("disabled");
    expect(config.awsRegion).toBe("us-east-1");
    expect(config.workerMode).toBe("once");
    expect(config.workerExecutionLocation).toBe("local");
    expect(config.workerConcurrency).toBe(1);
    expect(config.workerPollIntervalMs).toBe(2_000);
    expect(config.workerErrorBackoffMs).toBe(5_000);
    expect(config.workerLeaseSeconds).toBe(120);
  });

  it("accepts configured local media and speech providers", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      MEDIA_PROVIDER: "yt-dlp-audio",
      EXPORT_SOURCE_PROVIDER: "yt-dlp",
      YT_DLP_PATH: "/opt/tools/yt-dlp",
      SPEECH_TO_TEXT_PROVIDER: "whisper-cpp",
      WHISPER_CPP_PATH: "/opt/whisper/whisper-cli",
      WHISPER_CPP_MODEL_PATH: "/opt/whisper/models/model.bin",
      WHISPER_CPP_MODEL_NAME: "large-v3-turbo",
    });

    expect(config.mediaProvider).toBe("yt-dlp-audio");
    expect(config.exportSourceProvider).toBe("yt-dlp");
    expect(config.speechToTextProvider).toBe("whisper-cpp");
    expect(config.whisperCppModelName).toBe("large-v3-turbo");
  });

  it("enables local word timing only with explicit Python and audio acquisition", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      MEDIA_PROVIDER: "yt-dlp-audio",
      VERA_WORD_TIMING_PYTHON: "/opt/timeline/bin/python3",
    });

    expect(config.wordTimingPython).toBe("/opt/timeline/bin/python3");
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        VERA_WORD_TIMING_PYTHON: "/opt/timeline/bin/python3",
      }),
    ).toThrow("VERA_WORD_TIMING_PYTHON requires MEDIA_PROVIDER=yt-dlp-audio");
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        MEDIA_PROVIDER: "yt-dlp-audio",
        WORKER_EXECUTION_LOCATION: "hosted",
        VERA_WORD_TIMING_PYTHON: "/opt/timeline/bin/python3",
      }),
    ).toThrow("VERA_WORD_TIMING_PYTHON is only supported by local workers");
  });

  it("enables full-video cutting only by separate opt-in and requires a fixed absolute output root", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      EXPORT_SOURCE_PROVIDER: "yt-dlp",
      CLIP_EXPORT_DIR: "/private/research-exports",
      YT_DLP_PATH: "/opt/yt-dlp",
      FFMPEG_PATH: "/opt/ffmpeg",
      FFPROBE_PATH: "/opt/ffprobe",
    });
    expect(config.exportSourceProvider).toBe("yt-dlp");
    expect(config.mediaProvider).toBe("disabled");
    expect(config.clipExportDir).toBe("/private/research-exports");
    expect(config.ffmpegPath).toBe("/opt/ffmpeg");
    expect(config.ffprobePath).toBe("/opt/ffprobe");
    expect(() => loadConfig({ CLIP_EXPORT_DIR: "./relative" })).toThrow(
      "CLIP_EXPORT_DIR must be an absolute local directory",
    );
    expect(() => loadConfig({ EXPORT_SOURCE_PROVIDER: "automatic" })).toThrow();
  });

  it("requires explicit model provenance for whisper.cpp", () => {
    expect(() =>
      loadConfig({ SPEECH_TO_TEXT_PROVIDER: "whisper-cpp" }),
    ).toThrow("WHISPER_CPP_MODEL_PATH is required");
  });

  it("accepts an explicitly configured AWS translation provider", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      TRANSLATION_PROVIDER: "aws-translate",
      AWS_TRANSLATE_TERMINOLOGY: "research-project-terms",
      AWS_REGION: "us-west-2",
    });

    expect(config.translationProvider).toBe("aws-translate");
    expect(config.awsTranslateTerminology).toBe("research-project-terms");
    expect(config.awsRegion).toBe("us-west-2");
  });

  it("requires the protected catalog signing key and key ID together", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        LOCAL_MODEL_CATALOG_SIGNING_KEY_ID: "catalog-key-1",
      }),
    ).toThrow("must be configured together");

    expect(
      loadConfig({
        NODE_ENV: "test",
        LOCAL_MODEL_CATALOG_SIGNING_KEY_ID: "catalog-key-1",
        LOCAL_MODEL_CATALOG_SIGNING_PRIVATE_KEY_BASE64: "cHJpdmF0ZS1rZXk=",
      }),
    ).toMatchObject({ localModelCatalogSigningKeyId: "catalog-key-1" });
  });

  it("accepts an explicitly configured yt-dlp caption provider", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      CAPTION_PROVIDER: "yt-dlp",
      YT_DLP_PATH: "/opt/tools/yt-dlp",
    });

    expect(config.captionProvider).toBe("yt-dlp");
    expect(config.ytDlpPath).toBe("/opt/tools/yt-dlp");
  });

  it("keeps official YouTube search optional and backend-configured", () => {
    expect(loadConfig({ NODE_ENV: "test" }).youtubeApiKey).toBeUndefined();
    expect(
      loadConfig({ NODE_ENV: "test", YOUTUBE_API_KEY: "fixture-api-key" })
        .youtubeApiKey,
    ).toBe("fixture-api-key");
  });

  it("defaults the team search limit to 100 and validates overrides", () => {
    expect(loadConfig({ NODE_ENV: "test" }).youtubeDailySearchLimit).toBe(100);
    expect(
      loadConfig({ NODE_ENV: "test", YOUTUBE_DAILY_SEARCH_LIMIT: "12" })
        .youtubeDailySearchLimit,
    ).toBe(12);
    for (const value of ["0", "-1", "1.5", "NaN", "", "2147483648"])
      expect(() =>
        loadConfig({ NODE_ENV: "test", YOUTUBE_DAILY_SEARCH_LIMIT: value }),
      ).toThrow();
  });

  it("rejects exposing the local agent", () => {
    expect(() => loadConfig({ LOCAL_AGENT_HOST: "0.0.0.0" })).toThrow(
      "Local services must bind to a loopback address",
    );
  });

  it("allows only the supervised desktop agent to bind an ephemeral port", () => {
    expect(
      loadConfig({
        APP_RUNTIME_ROLE: "desktop-local",
        LOCAL_AGENT_PORT: "0",
      }).localAgentPort,
    ).toBe(0);
    expect(() => loadConfig({ LOCAL_AGENT_PORT: "0" })).toThrow(
      "Only the supervised desktop agent",
    );
  });

  it("requires an explicit bucket for S3 mode", () => {
    expect(() => loadConfig({ OBJECT_STORE_MODE: "s3" })).toThrow(
      "TRANSCRIPT_BUCKET is required",
    );
  });

  it("fails closed unless every production cloud boundary is explicit", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      "Production requires PostgreSQL",
    );

    const config = loadConfig({
      NODE_ENV: "production",
      CLOUD_DATABASE_MODE: "postgres",
      DATABASE_URL: "postgresql://runtime@db.internal/research_video_clips",
      DATABASE_SSL_MODE: "verify-full",
      DATABASE_CA_CERT_PATH: "/fixtures/rds-ca.pem",
      CLOUD_AUTH_MODE: "cognito",
      COGNITO_USER_POOL_ID: "us-east-1_example",
      COGNITO_CLIENT_ID: "public-client-id",
      COGNITO_DOMAIN: "https://auth.example.test",
      COGNITO_REDIRECT_URI: "research-video-clips://oauth/callback",
      COGNITO_LOGOUT_URI: "research-video-clips://oauth/logout",
      OBJECT_STORE_MODE: "s3",
      TRANSCRIPT_BUCKET: "private-production-transcripts",
      QUEUE_MODE: "sqs",
      JOB_QUEUE_URL: "https://sqs.us-east-1.amazonaws.com/123/jobs",
      TRANSLATION_PROVIDER: "aws-translate",
      PUBLIC_API_ORIGIN: "https://api.example.test",
    });

    expect(config).toMatchObject({
      cloudDatabaseMode: "postgres",
      databaseSslMode: "verify-full",
      cloudAuthMode: "cognito",
      objectStoreMode: "s3",
      queueMode: "sqs",
      translationProvider: "aws-translate",
    });
  });

  it("accepts bounded continuous hosted worker settings", () => {
    const config = loadConfig({
      WORKER_MODE: "continuous",
      WORKER_EXECUTION_LOCATION: "hosted",
      WORKER_CONCURRENCY: "4",
      WORKER_POLL_INTERVAL_MS: "750",
      WORKER_ERROR_BACKOFF_MS: "3000",
      WORKER_LEASE_SECONDS: "180",
    });

    expect(config.workerMode).toBe("continuous");
    expect(config.workerExecutionLocation).toBe("hosted");
    expect(config.workerConcurrency).toBe(4);
    expect(config.workerPollIntervalMs).toBe(750);
    expect(config.workerErrorBackoffMs).toBe(3_000);
    expect(config.workerLeaseSeconds).toBe(180);
  });

  it("rejects unsafe worker concurrency and lease settings", () => {
    expect(() => loadConfig({ WORKER_CONCURRENCY: "9" })).toThrow();
    expect(() => loadConfig({ WORKER_LEASE_SECONDS: "10" })).toThrow();
  });

  it("rejects every incomplete or exposed Mac pilot mode", () => {
    const valid = {
      VERA_RUNTIME_MODE: "mac-pilot",
      DATABASE_MODE: "postgres",
      OBJECT_STORE_MODE: "local",
      PILOT_PG_URL:
        "postgresql://test:somepassword@127.0.0.1:5432/vera50_test_config",
      PILOT_OBJECT_ROOT: "/tmp/vera50-test-objects",
      LOCAL_UPLOAD_SIGNING_SECRET: "not-a-real-secret-32-characters-long",
    };
    expect(loadConfig(valid).runtimeMode).toBe("mac-pilot");
    for (const [key, value] of Object.entries({
      CLOUD_API_HOST: "0.0.0.0",
      OBJECT_STORE_MODE: "memory",
      DATABASE_MODE: "pglite",
      PILOT_PG_URL: "postgresql://test:pass@remote.example/vera",
      PILOT_OBJECT_ROOT: "relative-root",
      LOCAL_UPLOAD_SIGNING_SECRET: "weak",
    })) {
      expect(() => loadConfig({ ...valid, [key]: value })).toThrow();
    }
    expect(() => loadConfig({ ...valid, PILOT_PG_URL: undefined })).toThrow();
    expect(() =>
      loadConfig({ ...valid, LOCAL_UPLOAD_SIGNING_SECRET: undefined }),
    ).toThrow();
    expect(loadConfig({ NODE_ENV: "test" }).databaseMode).toBe("pglite");
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      "Production configuration must explicitly select a durable runtime",
    );
  });
});

describe("browser BFF configuration boundary", () => {
  const valid = {
    NODE_ENV: "production",
    CLOUD_API_PORT: "43211",
    // A production browser BFF also needs the durable, loopback Mac-pilot
    // foundation; neither PR's safety prerequisites can be optional.
    VERA_RUNTIME_MODE: "mac-pilot",
    DATABASE_MODE: "postgres",
    OBJECT_STORE_MODE: "local",
    PILOT_PG_URL:
      "postgresql://test:somepassword@127.0.0.1:5432/vera50_test_config",
    PILOT_OBJECT_ROOT: "/tmp/vera50-test-objects",
    LOCAL_UPLOAD_SIGNING_SECRET: "not-a-real-secret-32-characters-long",
    CLOUD_AUTH_MODE: "browser",
    CLOUD_API_HOST: "127.0.0.1",
    BROWSER_PUBLIC_ORIGIN: "https://research.example",
    BROWSER_CALLBACK_URL: "https://research.example/cloud-api/auth/callback",
    BROWSER_LOGOUT_URL: "https://research.example/",
    COGNITO_ISSUER:
      "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example",
    COGNITO_DOMAIN: "https://vera.auth.us-east-1.amazoncognito.com",
    COGNITO_CLIENT_ID: "test-client",
    COGNITO_CLIENT_SECRET: "test-only-not-real",
    PILOT_PUBLIC_AUTH_MODE: "vera",
  };
  it("keeps Discord sign-in disabled without credentials and ignores nonexact flags", () => {
    expect(loadConfig({}).discordSignInEnabled).toBe(false);
    for (const flag of [undefined, "false", "TRUE", "1", "yes", " true", ""]) {
      expect(
        loadConfig({
          ...valid,
          DISCORD_SIGN_IN_ENABLED: flag,
          DISCORD_CLIENT_ID: "synthetic-client",
          DISCORD_CLIENT_SECRET: "synthetic-secret",
        }),
      ).toMatchObject({
        discordSignInEnabled: false,
        discordClientId: undefined,
        discordClientSecret: undefined,
        discordCallbackUrl: undefined,
      });
    }
  });
  it("requires complete server credentials and derives the only Discord callback from the browser origin", () => {
    const enabled = {
      ...valid,
      DISCORD_SIGN_IN_ENABLED: "true",
      DISCORD_CLIENT_ID: "synthetic-client",
      DISCORD_CLIENT_SECRET: "synthetic-secret",
    };
    expect(
      loadConfig({
        ...enabled,
        DISCORD_CALLBACK_URL: "https://wrong.example/auth/callback",
      }),
    ).toMatchObject({
      discordSignInEnabled: true,
      discordClientId: "synthetic-client",
      discordClientSecret: "synthetic-secret",
      discordCallbackUrl:
        "https://research.example/cloud-api/auth/discord/callback",
    });
    for (const invalid of [
      undefined,
      "",
      " ",
      "bad:credential",
      "bad\ncredential",
    ]) {
      expect(() =>
        loadConfig({ ...enabled, DISCORD_CLIENT_ID: invalid }),
      ).toThrow("DISCORD_CLIENT_ID");
      expect(() =>
        loadConfig({ ...enabled, DISCORD_CLIENT_SECRET: invalid }),
      ).toThrow("DISCORD_CLIENT_SECRET");
    }
    expect(() =>
      loadConfig({ ...enabled, APP_RUNTIME_ROLE: "desktop-local" }),
    ).toThrow("requires browser cloud API mode");
    expect(() =>
      loadConfig({ ...enabled, CLOUD_AUTH_MODE: "development" }),
    ).toThrow("requires browser cloud API mode");
    expect(() =>
      loadConfig({
        ...enabled,
        BROWSER_PUBLIC_ORIGIN: "http://research.example",
      }),
    ).toThrow("exact bare HTTPS origin");
  });
  it("serves no Authoring address unless both settings are given, and never by default through the tunnel", () => {
    const on = {
      ...valid,
      AUTHORING_PORT: "43310",
      AUTHORING_FRONT_DOOR_SECRET_FILE: "/private/front-door.secret",
    };
    expect(loadConfig(valid).authoringPort).toBeUndefined();
    expect(loadConfig(on)).toMatchObject({
      authoringPort: 43310,
      authoringThroughTunnel: false,
    });
    for (const value of ["1", "TRUE", "yes", " true", ""])
      expect(
        loadConfig({ ...on, AUTHORING_THROUGH_TUNNEL: value })
          .authoringThroughTunnel,
        value,
      ).toBe(false);
    expect(
      loadConfig({ ...on, AUTHORING_THROUGH_TUNNEL: "true" })
        .authoringThroughTunnel,
    ).toBe(true);
    for (const wrong of [
      { AUTHORING_PORT: undefined },
      { AUTHORING_FRONT_DOOR_SECRET_FILE: undefined },
      { AUTHORING_FRONT_DOOR_SECRET_FILE: "relative.secret" },
      { AUTHORING_PORT: String(loadConfig(valid).cloudApiPort) },
      { AUTHORING_PORT: String(loadConfig(valid).operatorPort) },
    ])
      expect(
        () => loadConfig({ ...on, ...wrong }),
        JSON.stringify(wrong),
      ).toThrow();
    expect(() =>
      loadConfig({
        AUTHORING_PORT: "43310",
        AUTHORING_FRONT_DOOR_SECRET_FILE: "/private/front-door.secret",
      }),
    ).toThrow("browser sign-in");
  });
  it("configures the private Research listener only on its own opt-in port", () => {
    const frontDoor = {
      ...valid,
      AUTHORING_PORT: "43310",
      AUTHORING_FRONT_DOOR_SECRET_FILE: "/private/front-door.secret",
    };
    expect(loadConfig(frontDoor).authoringResearchPort).toBeUndefined();
    expect(
      loadConfig({ ...frontDoor, AUTHORING_RESEARCH_PORT: "43320" })
        .authoringResearchPort,
    ).toBe(43_320);
    expect(() =>
      loadConfig({ ...valid, AUTHORING_RESEARCH_PORT: "43320" }),
    ).toThrow("requires AUTHORING_PORT");
    for (const port of [
      100,
      43_310,
      loadConfig(valid).cloudApiPort,
      loadConfig(valid).operatorPort,
    ])
      expect(() =>
        loadConfig({ ...frontDoor, AUTHORING_RESEARCH_PORT: String(port) }),
      ).toThrow();
    const privateOn = { ...frontDoor, AUTHORING_RESEARCH_PORT: "43320" };
    for (const name of [
      "PILOT_OWNER_PORT",
      "CLOUD_API_PORT",
      "OPERATOR_PORT",
      "AUTHORING_PORT",
    ])
      expect(() => loadConfig({ ...privateOn, [name]: "43320" }), name).toThrow(
        `AUTHORING_RESEARCH_PORT must be a separate port: it is the same as ${name}`,
      );
    expect(
      loadConfig({ ...privateOn, PILOT_OWNER_PORT: "43212" })
        .authoringResearchPort,
    ).toBe(43_320);
  });
  it("requires explicit VERA mode and rejects stale Access configuration", () => {
    expect(loadConfig(valid).pilotPublicAuthMode).toBe("vera");
    expect(() =>
      loadConfig({ ...valid, PILOT_PUBLIC_AUTH_MODE: undefined }),
    ).toThrow("PILOT_PUBLIC_AUTH_MODE=vera");
    expect(() =>
      loadConfig({ ...valid, PILOT_PUBLIC_AUTH_MODE: "access" }),
    ).toThrow();
    for (const old of [
      { CF_ACCESS_TEAM_DOMAIN: "https://vera-test.cloudflareaccess.com" },
      { CF_ACCESS_AUD: "a".repeat(64) },
      {
        CF_ACCESS_TEAM_DOMAIN: "https://vera-test.cloudflareaccess.com",
        CF_ACCESS_AUD: "a".repeat(64),
      },
    ])
      expect(() => loadConfig({ ...valid, ...old })).toThrow(
        "Remove CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD",
      );
    expect(() => loadConfig({ ...valid, CLOUD_API_PORT: "43111" })).toThrow(
      "dedicated unprivileged pilot port",
    );
    expect(() => loadConfig({ ...valid, CLOUD_API_PORT: "443" })).toThrow(
      "dedicated unprivileged pilot port",
    );
    expect(() => loadConfig({ ...valid, CLOUD_API_HOST: "::1" })).toThrow(
      "CLOUD_API_HOST=127.0.0.1",
    );
    expect(() => loadConfig({ ...valid, OPERATOR_PORT: "43211" })).toThrow(
      "OPERATOR_PORT must differ",
    );
    expect(() => loadConfig({ PILOT_PUBLIC_AUTH_MODE: "vera" })).toThrow(
      "production browser Mac pilot",
    );
    const nonstandardOrigin = "https://research.example:8443";
    expect(() =>
      loadConfig({
        ...valid,
        BROWSER_PUBLIC_ORIGIN: nonstandardOrigin,
        BROWSER_CALLBACK_URL: `${nonstandardOrigin}/cloud-api/auth/callback`,
        BROWSER_LOGOUT_URL: `${nonstandardOrigin}/`,
      }),
    ).toThrow("standard HTTPS port 443");
    expect(loadConfig(valid).operatorPort).toBe(43_114);
    expect(loadConfig(valid).diskPauseBelowMb).toBe(2_048);
  });
  it("requires explicit browser auth for production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      "Production cloud API requires browser BFF mode",
    );
    expect(() => loadConfig(valid)).not.toThrow();
    expect(() =>
      loadConfig({ ...valid, VERA_RUNTIME_MODE: "development" }),
    ).toThrow(
      "Production configuration must explicitly select a durable runtime",
    );
    expect(() =>
      loadConfig({ ...valid, CLOUD_AUTH_MODE: "development" }),
    ).toThrow("Production cloud API requires browser BFF mode");
  });
  it("rejects public dev bearer and untrusted browser ingress", () => {
    expect(() => loadConfig({ CLOUD_API_HOST: "0.0.0.0" })).toThrow(
      "Development bearer API must bind to loopback",
    );
    expect(() => loadConfig({ ...valid, CLOUD_API_HOST: "0.0.0.0" })).toThrow(
      "Browser BFF must be behind a local TLS ingress",
    );
    expect(() =>
      loadConfig({ ...valid, TRUSTED_PROXY_PEERS: "10.0.0.1" }),
    ).toThrow();
  });
  it("rejects incomplete, http or nonexact HTTPS public origin/callback", () => {
    expect(() =>
      loadConfig({ ...valid, COGNITO_CLIENT_SECRET: undefined }),
    ).toThrow("COGNITO_CLIENT_SECRET");
    expect(() =>
      loadConfig({
        ...valid,
        BROWSER_PUBLIC_ORIGIN: "http://research.example",
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        ...valid,
        BROWSER_PUBLIC_ORIGIN: "https://research.example/path",
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        ...valid,
        BROWSER_CALLBACK_URL: "https://evil.example/callback",
      }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...valid, BROWSER_SESSION_IDLE_MS: "2592000001" }),
    ).toThrow();
  });
});

describe("managed local Research configuration", () => {
  const valid = {
    NODE_ENV: "development",
    VERA_RUNTIME_MODE: "managed-local",
    CLOUD_AUTH_MODE: "development",
    CLOUD_API_HOST: "127.0.0.1",
    LOCAL_AGENT_HOST: "127.0.0.1",
    DATABASE_MODE: "pglite",
    OBJECT_STORE_MODE: "local",
    QUEUE_MODE: "memory",
    DATA_DIR: "/private/vera-managed",
    PILOT_OBJECT_ROOT: "/private/vera-managed/transcript-objects",
    LOCAL_UPLOAD_SIGNING_SECRET:
      "test-only-signing-secret-with-more-than-32-bytes",
    WORKER_MODE: "continuous",
    WORKER_EXECUTION_LOCATION: "local",
    WORKER_AUTHORIZATION:
      "Bearer 83d2ba23-ea11-4343-8c2b-a19a821f7a12|managed:76495c1e-3d89-4f0b-a9a1-2320d1a492f6",
  };
  it("allows signed local objects with an isolated PGlite catalog and continuous worker", () => {
    const config = loadConfig(valid);
    expect(config.runtimeMode).toBe("managed-local");
    expect(config.databaseMode).toBe("pglite");
    expect(config.objectStoreMode).toBe("local");
    expect(config.workerMode).toBe("continuous");
  });
  it("rejects production, remote, memory-object, hosted-worker and weak secret bypasses", () => {
    for (const [key, value] of Object.entries({
      NODE_ENV: "production",
      CLOUD_AUTH_MODE: "browser",
      CLOUD_API_HOST: "0.0.0.0",
      LOCAL_AGENT_HOST: "10.0.0.1",
      DATABASE_MODE: "postgres",
      OBJECT_STORE_MODE: "memory",
      QUEUE_MODE: "sqs",
      PILOT_OBJECT_ROOT: "./relative",
      LOCAL_UPLOAD_SIGNING_SECRET: "weak",
      WORKER_MODE: "once",
      WORKER_EXECUTION_LOCATION: "hosted",
      WORKER_AUTHORIZATION: "",
    })) {
      expect(() => loadConfig({ ...valid, [key]: value }), key).toThrow();
    }
  });
});

describe("AWS development durability", () => {
  const durable = {
    AWS_DEV_DURABILITY: "enabled",
    CLOUD_AUTH_MODE: "cognito",
    COGNITO_USER_POOL_ID: "us-east-1_example",
    COGNITO_CLIENT_ID: "public-fixture",
    COGNITO_DOMAIN: "https://auth.example.test",
    COGNITO_REDIRECT_URI: "research-video-clips://oauth/callback",
    COGNITO_LOGOUT_URI: "research-video-clips://oauth/logout",
    PUBLIC_API_ORIGIN: "https://api.example.test",
    OBJECT_STORE_MODE: "s3",
    TRANSCRIPT_BUCKET: "fixture-transcripts",
    QUEUE_MODE: "sqs",
    JOB_QUEUE_URL:
      "https://sqs.us-east-1.amazonaws.com/123456789012/transcription",
  };

  it("keeps ordinary memory mode and requires explicit durable config", () => {
    expect(loadConfig({})).toMatchObject({
      awsDevDurability: "disabled",
      objectStoreMode: "memory",
      queueMode: "memory",
    });
    expect(loadConfig(durable)).toMatchObject({
      awsDevDurability: "enabled",
      cloudDatabaseMode: "pglite",
      objectStoreMode: "s3",
      queueMode: "sqs",
    });
  });

  it.each([
    { OBJECT_STORE_MODE: "memory" },
    { QUEUE_MODE: "memory" },
    { TRANSCRIPT_BUCKET: undefined },
    { JOB_QUEUE_URL: undefined },
    { JOB_QUEUE_URL: "%%% invalid %%%" },
    { JOB_QUEUE_URL: "https://sqs.us-west-1.amazonaws.com/123456789012/jobs" },
    {
      JOB_QUEUE_URL:
        "https://sqs.us-east-1.amazonaws.com/123456789012/jobs.fifo",
    },
    { CLOUD_AUTH_MODE: "development" },
    { PUBLIC_API_ORIGIN: "http://api.example.test" },
  ])("rejects an unsafe durable configuration: %j", (override) => {
    expect(() => loadConfig({ ...durable, ...override })).toThrow();
  });
});

describe("pilot invited transcription policy configuration", () => {
  it("defaults off with bounded limits", () => {
    const config = loadConfig({});
    expect(config.pilotInvitedTranscriptionEnabled).toBe(false);
    expect(config.pilotQueueLimits).toEqual({
      personOutstanding: 5,
      projectOutstanding: 20,
      personDaily: 10,
      projectDaily: 50,
    });
  });

  it("parses explicit opt-in and all four independent positive limits", () => {
    const config = loadConfig({
      PILOT_INVITED_TRANSCRIPTION_ENABLED: "true",
      PILOT_TRANSCRIPTION_PERSON_OUTSTANDING: "3",
      PILOT_TRANSCRIPTION_PROJECT_OUTSTANDING: "17",
      PILOT_TRANSCRIPTION_PERSON_DAILY: "9",
      PILOT_TRANSCRIPTION_PROJECT_DAILY: "31",
    });
    expect(config.pilotInvitedTranscriptionEnabled).toBe(true);
    expect(config.pilotQueueLimits).toEqual({
      personOutstanding: 3,
      projectOutstanding: 17,
      personDaily: 9,
      projectDaily: 31,
    });
  });

  it.each(["", "1", "TRUE", "yes", " false"])(
    "rejects invalid opt-in %j",
    (value) => {
      expect(() =>
        loadConfig({ PILOT_INVITED_TRANSCRIPTION_ENABLED: value }),
      ).toThrow();
    },
  );

  it.each([
    "PILOT_TRANSCRIPTION_PERSON_OUTSTANDING",
    "PILOT_TRANSCRIPTION_PROJECT_OUTSTANDING",
    "PILOT_TRANSCRIPTION_PERSON_DAILY",
    "PILOT_TRANSCRIPTION_PROJECT_DAILY",
  ])("rejects invalid values for %s", (key) => {
    for (const value of ["", "0", "-1", "1.5", "NaN", "10001", "Infinity"]) {
      expect(() => loadConfig({ [key]: value })).toThrow();
    }
  });
});
