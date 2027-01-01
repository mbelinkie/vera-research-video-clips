// script-to-timeline #2055: the one setting that opens Research's private listener,
// on the host as the Mac runs it. See shared-host.postgres.test.ts for how.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";
import { opened, run } from "./testing/shared-mac-suite.ts";

run("Authoring's way into Research, from the host's settings", () => {
  let mac: SyntheticMac;
  beforeAll(async () => {
    mac = await startSyntheticMac();
    await opened(mac);
  });
  afterAll(() => mac?.stop());

  it("stays off, names what is missing, then lets a signed-in person read their own project", async () => {
    const projects = `/authoring/research/${mac.projectId}/projects`;
    const off = await (await mac.signIn()).call("GET", projects);
    expect(off.status).toBe(503);

    const free = createServer();
    await new Promise<void>((done) => free.listen(0, "127.0.0.1", done));
    const { port } = free.address() as AddressInfo;
    await new Promise((done) => free.close(done));
    const pilot = { AUTHORING_RESEARCH_PORT: String(port) };
    await mac.writeEnv(pilot);
    const refused = await mac.pilot("run-authoring");
    expect(refused.code).toBe(1);
    expect(refused.output).toContain(
      "SHARED_RESEARCH_PYTHON is missing in shared.env",
    );
    for (const command of ["disconnect", "stop"] as const) {
      const closed = await mac.pilot(command);
      expect(closed.code, closed.output).toBe(0);
    }

    const python = join(mac.root, "media-python");
    await writeFile(python, "#!/bin/sh\nexit 4\n");
    await chmod(python, 0o700);
    await mkdir(join(mac.root, "media"));
    await mac.writeEnv(pilot, {
      SHARED_RESEARCH_PYTHON: python,
      SHARED_RESEARCH_MEDIA_ROOT: join(mac.root, "media"),
    });
    const started = await mac.pilot("start");
    expect(started.code, started.output).toBe(0);
    await expect
      .poll(
        async () => {
          const on = await (
            await mac.signIn()
          )
            .call("GET", projects)
            .catch(() => undefined);
          return on?.status === 200 ? JSON.parse(on.text) : on?.status;
        },
        { timeout: 60_000, interval: 1_000 },
      )
      .toEqual({ projects: [{ id: mac.projectId, name: "Bridges" }] });
    // The listener itself answers nobody without a credential of their own.
    const direct = await mac.ask(port, "GET", "/api/projects", {
      host: `127.0.0.1:${port}`,
    });
    expect(direct.status).toBe(401);
  }, 180_000);
});
