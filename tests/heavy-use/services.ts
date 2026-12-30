import { execFileSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer as tlsServer } from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setImmediate, setTimeout } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import {
  asCloudDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { createPostgresDatabase } from "../../packages/db-cloud/src/pg-database.ts";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import type { Pool } from "pg";
import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import type { IdentityProvider } from "../../apps/cloud-api/src/browser-auth/provider.ts";
import { createBrowserAuth } from "../../apps/cloud-api/src/browser-auth/routes.ts";
import { MemorySessionStore } from "../../apps/cloud-api/src/browser-auth/sessions.ts";
import { registerWebApp } from "../../apps/cloud-api/src/front-door/web-app.ts";
import { ClaimingWordTimingWorker } from "../../apps/worker/src/word-timing.ts";
import { TranscriptionWorkerService } from "../../apps/worker/src/worker.ts";
import { createPilotWordTimingAdapter } from "../../scripts/pilot-host/worker.ts";
import { names, seed, type Fixture } from "./fixture.ts";
import {
  ALIGN_MS,
  minutesFrom,
  type Report,
  type RequestSample,
  type WorkerSample,
} from "./report.ts";

export type Ready = Fixture & { origin: string; cookies: string[] };

const scratch = process.argv[3]!;
const pgUrl = process.env.HEAVY_USE_DISPOSABLE_URL;
const shutdown = new AbortController();
const started = new AbortController();
process.on("message", (message) => {
  if (message === "start") started.abort();
  if (message === "stop") shutdown.abort();
});
process.once("disconnect", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());
const until = (signal: AbortSignal) =>
  new Promise<void>((done) => {
    if (signal.aborted) done();
    else signal.addEventListener("abort", () => done(), { once: true });
  });

const noProvider = () => {
  throw new Error("Heavy-use tests have no external identity provider.");
};
const provider: IdentityProvider = {
  authorizeUrl: noProvider,
  logoutUrl: noProvider,
  exchange: noProvider,
  refresh: noProvider,
  revoke: async () => {},
};
const objectRoot = join(scratch, "objects");
const store = new LocalTranscriptObjectStore(objectRoot);
const write = (name: string, data: unknown) =>
  writeFile(join(scratch, name), JSON.stringify(data));

async function runWorker(
  catalog: SharedProjectCatalog,
  database: CloudDatabase,
  actor: AuthenticatedActor,
) {
  const leaseSeconds = 60;
  const adapter = createPilotWordTimingAdapter(
    catalog,
    actor,
    (action) => action(),
    leaseSeconds,
  );
  const worker: WorkerSample[] = [];
  let tokenCount = 0;
  const runner = new ClaimingWordTimingWorker({
    controlPlane: {
      ...adapter,
      complete: (jobId, result) => {
        tokenCount = result.tokens.length;
        return adapter.complete(jobId, result);
      },
    },
    media: {
      acquireAuthorizedSource: async (videoId, directory) => ({
        videoId,
        scratchPath: join(directory, "synthetic.flac"),
        byteSize: 0,
        provider: "fixture",
        format: "flac",
        contentSha256: "0".repeat(64),
      }),
    },
    alignment: async () => ({
      async align({ transcript, signal }) {
        // Saturate one processor using short CPU slices so lease heartbeats
        // can still run. The real worker and catalog handle all result bytes.
        const end = performance.now() + ALIGN_MS;
        let state = 1;
        do {
          const sliceEnd = performance.now() + 8;
          do {
            for (let i = 0; i < 30_000; i++)
              state = (Math.imul(state, 1664525) + 1013904223) | 0;
          } while (performance.now() < sliceEnd);
          await setImmediate();
          signal.throwIfAborted();
        } while (performance.now() < end);
        const segments = new Map(
          transcript.segments.map((segment) => [segment.id, segment]),
        );
        const artifactId =
          "sha256:" +
          createHash("sha256")
            .update(randomUUID() + state)
            .digest("hex");
        return {
          ...transcript,
          track: {
            ...transcript.track,
            alignment: {
              artifactId,
              fingerprint: artifactId.slice(7),
              sourceContentSha256: transcript.track.contentSha256,
            },
          },
          tokens: transcript.tokens.map((token, index) => {
            const segment = segments.get(token.segmentId)!;
            const wordMs = (segment.endMs - segment.startMs) / 10;
            const startMs = segment.startMs + (index % 10) * wordMs;
            return {
              ...token,
              startMs,
              endMs: startMs + wordMs,
              alignmentStatus: "acoustic",
            };
          }),
        };
      },
    }),
    scratchRoot: join(scratch, "alignment-scratch"),
    heartbeatIntervalMs: 10_000,
    logFailure: (error) => console.error("Word timing failed", error),
  });
  const service = new TranscriptionWorkerService(
    {
      async runOnce() {
        const started = Date.now();
        tokenCount = 0;
        const result = await runner.runOnce();
        if (result !== "idle")
          worker.push({
            started,
            finished: Date.now(),
            result,
            tokens: tokenCount,
          });
        return result;
      },
    },
    {
      concurrency: 1,
      idlePollMs: 1_000,
      onUnexpectedError: (error) => console.error("Worker poll failed", error),
    },
  );
  await until(AbortSignal.any([started.signal, shutdown.signal]));
  await service.run(shutdown.signal);
  const { rows } = await database.query<{ count: number }>(`
    SELECT count(*)::integer AS count FROM jobs
    JOIN transcript_versions v ON v.id::text = jobs.payload ->> 'resultVersionId'
    WHERE jobs.kind = 'word_timing' AND jobs.state = 'complete'
  `);
  await write("worker.json", { worker, published: rows[0]!.count });
}

async function loopbackOrigin() {
  const socket = createServer();
  try {
    await new Promise<void>((done, fail) =>
      socket.once("error", fail).listen(0, "127.0.0.1", done),
    );
    const address = socket.address();
    if (!address || typeof address === "string")
      throw new Error("No loopback address");
    return `https://127.0.0.1:${address.port}`;
  } finally {
    socket.close();
  }
}

async function api() {
  const webRoot = resolve("dist/web");
  if (!existsSync(join(webRoot, "index.html")))
    throw new Error("Build the signed-in web app before running heavy-use.");
  await mkdir(objectRoot, { mode: 0o700 });
  const origin = await loopbackOrigin();
  const issuer = new LocalStagedUploadUrlIssuer(
    origin + "/cloud-api/",
    randomUUID().repeat(2),
  );
  const native = pgUrl ? createPostgresDatabase(pgUrl) : undefined;
  const input = native ?? new PGlite();
  const database = asCloudDatabase(input);
  await runCloudMigrations(input);
  const catalog = new SharedProjectCatalog(database, store, undefined, issuer);
  const sessions = new MemorySessionStore(provider);
  const cookies = [];
  const actors = [];
  for (const name of names) {
    const subject = `cognito:https://synthetic.example.test#${randomUUID()}`;
    const email = name.toLowerCase().replaceAll(" ", ".") + "@example.test";
    const user = await catalog.registerVerifiedSubject(subject, name, {
      email,
      observedAt: new Date(),
    });
    actors.push({ userId: user.id, externalSubject: subject });
    const { id } = sessions.create({
      subject,
      verifiedEmail: email,
      accessToken: "synthetic-access",
      refreshToken: "synthetic-refresh",
      expiresAtMs: Date.now() + 2 * 60 * 60_000,
    });
    cookies.push(id);
  }
  const fixture = await seed(
    database,
    catalog,
    store,
    actors,
    minutesFrom(process.env.HEAVY_USE_MINUTES),
  );
  const auth = createBrowserAuth({
    publicOrigin: origin,
    trustedProxyPeers: ["127.0.0.1"],
    provider,
    catalog,
    sessions,
  });
  const app = createCloudApi({
    catalog,
    browserAuth: auth,
    authenticate: (request) => auth.authenticate(request),
    publicApiOrigin: origin,
    localArtifacts: { store, issuer, objectRoot },
  });
  if (process.env.HEAVY_USE_PROBES === "1") {
    app.get("/__heavy-use/failure", async () => {
      throw Object.assign(new Error("Injected API failure"), {
        code: "heavy_use_probe",
      });
    });
    app.get("/__heavy-use/slow", async () => {
      await setTimeout(5_250);
      return "Injected slow response";
    });
  }

  const requests: RequestSample[] = [];
  const pool: Report["pool"] = [];
  // Observe the exact pool constructed by the pilot factory. A separate
  // observer samples PostgreSQL so its queries never take a pilot pool slot.
  const pgPool = native?.["pool"] as Pool | undefined;
  const poolNow = () =>
    pgPool && {
      inUse: pgPool.totalCount - pgPool.idleCount,
      waiting: pgPool.waitingCount,
      total: pgPool.totalCount,
    };
  const scope = new AsyncLocalStorage<RequestSample>();
  const originalError = console.error;
  console.error = (first: unknown, ...rest: unknown[]) => {
    const current = scope.getStore();
    if (
      current &&
      typeof first === "string" &&
      first.startsWith('{"event":"cloud_api_error",')
    ) {
      current.reason = (
        JSON.parse(first) as { error: RequestSample["reason"] }
      ).error;
    }
    originalError(first, ...rest);
  };
  app.addHook("onRequest", (request, _reply, done) => {
    const current = scope.getStore();
    if (current) current.route = request.routeOptions.url ?? "<unmatched>";
    done();
  });
  await registerWebApp(app, webRoot);
  const [handle] = app.server.listeners("request");
  if (!handle) throw new Error("Fastify request handler is missing");
  app.server.removeListener("request", handle);
  app.server.on("request", (request, response) => {
    const started = performance.now();
    const sample: RequestSample = {
      at: Date.now(),
      method: request.method ?? "UNKNOWN",
      route: request.url?.split("?", 1)[0] ?? "<unmatched>",
      ms: 0,
      status: null,
      poolStart: poolNow(),
    };
    response.once("close", () => {
      sample.ms = performance.now() - started;
      sample.aborted = !response.writableFinished;
      sample.status = response.headersSent ? response.statusCode : null;
      sample.poolEnd = poolNow();
      requests.push(sample);
    });
    scope.run(sample, () => handle.call(app.server, request, response));
  });
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  const upstream = await app.listen({ host: "127.0.0.1", port: 0 });
  const key = join(scratch, "key.pem");
  const cert = join(scratch, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=127.0.0.1",
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );
  const proxy = tlsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (request, response) => {
      const call = httpRequest(
        {
          host: "127.0.0.1",
          port: Number(new URL(upstream).port),
          path: request.url,
          method: request.method,
          headers: request.headers,
        },
        (result) => {
          response.writeHead(result.statusCode ?? 502, result.headers);
          result.pipe(response);
        },
      );
      response.once("close", () => {
        if (!response.writableFinished) call.destroy();
      });
      call.on("error", () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      request.pipe(call);
    },
  );
  await new Promise<void>((done, fail) =>
    proxy
      .once("error", fail)
      .listen(Number(new URL(origin).port), "127.0.0.1", done),
  );
  process.send!({ ...fixture, origin, cookies } satisfies Ready);
  await until(AbortSignal.any([started.signal, shutdown.signal]));
  histogram.enable();
  const timer = setInterval(() => {
    const sample = poolNow();
    if (sample) pool.push({ at: Date.now(), sample });
  }, 250);
  // PGlite has a single in-process database. The same worker runs against it
  // here, while native runs give the worker its own process and pool.
  const worker = native
    ? undefined
    : runWorker(catalog, database, fixture.worker);
  await until(shutdown.signal);
  histogram.disable();
  clearInterval(timer);
  try {
    await Promise.all([
      app.close(),
      new Promise<void>((done) => proxy.close(() => done())),
    ]);
    await worker;
    await write("api.json", {
      requests,
      pool,
      eventLoop: {
        p50: histogram.percentile(50) / 1e6,
        p95: histogram.percentile(95) / 1e6,
        worst: histogram.max / 1e6,
      },
    });
  } finally {
    console.error = originalError;
    await database.close();
  }
}

if (process.argv[2] === "api") {
  await api();
} else {
  if (!pgUrl)
    throw new Error("A separate worker requires disposable PostgreSQL.");
  const worker = JSON.parse(process.argv[4]!) as AuthenticatedActor;
  const database = createPostgresDatabase(pgUrl);
  try {
    process.send!("worker-ready");
    await runWorker(
      new SharedProjectCatalog(database, store),
      asCloudDatabase(database),
      worker,
    );
  } finally {
    await database.close();
  }
}
process.disconnect?.();
