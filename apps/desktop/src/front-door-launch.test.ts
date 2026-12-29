import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  decideOwnerNavigation,
  initialOwnerLauncher,
  isOwnerNavigation,
  parseOwnerOrigin,
  validateOwnerLauncher,
} from "./front-door-launch.ts";

const origin = "http://127.0.0.1:42317";
const project = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const directories = new Set<string>();
async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vera-owner-")));
  directories.add(home);
  await chmod(home, 0o700);
  const launcher = join(home, "VERA Research.html");
  await writeFile(launcher, "synthetic launcher", { mode: 0o600 });
  return { home, launcher };
}
afterEach(async () => {
  await Promise.all(
    [...directories].map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
  directories.clear();
});

describe("owner front-door launch boundary", () => {
  it("requires the canonical explicitly ported loopback origin", () => {
    expect(parseOwnerOrigin(origin)).toBe(origin);
    for (const invalid of [
      "",
      "http://127.0.0.1",
      "http://127.0.0.1:80",
      "http://127.0.0.1:1023",
      "http://127.0.0.1:65536",
      "http://localhost:42317",
      "http://127.1:42317",
      "http://[::1]:42317",
      "http://user@127.0.0.1:42317",
      "https://127.0.0.1:42317",
      origin + "/",
      origin + "?q=1",
      origin + "#x",
      " " + origin,
    ]) {
      expect(() => parseOwnerOrigin(invalid)).toThrow();
    }
  });
  it("allows only HTTP navigation on the configured origin", () => {
    for (const path of [
      "/",
      "/auth/login",
      `/p/${project}/research?sourceId=${project}`,
      `/p/${project}/authoring`,
    ]) {
      expect(isOwnerNavigation(origin, origin + path)).toBe(true);
    }
    for (const target of [
      "http://127.0.0.1:42318/",
      "http://localhost:42317/",
      "https://example.invalid/",
      "http://user@127.0.0.1:42317/",
      "file:///tmp/index.html",
      "rvc://app/index.html",
      "data:text/plain,fixture",
      `blob:${origin}/fixture`,
      "not a URL",
    ]) {
      expect(isOwnerNavigation(origin, target)).toBe(false);
    }
  });
  it("permits one programmatic private launcher load then only its initial owner transition", async () => {
    const { home, launcher } = await fixture();
    const url = await validateOwnerLauncher(home);
    expect(url).toBe(pathToFileURL(launcher).href);
    expect(decideOwnerNavigation(origin, "pending", url)).toEqual({
      allowed: false,
      state: "pending",
    });
    expect(decideOwnerNavigation(origin, "pending", origin + "/").allowed).toBe(
      false,
    );
    expect(initialOwnerLauncher(url, "pending")).toEqual({
      url,
      state: "launching",
    });
    expect(initialOwnerLauncher(url, "launching")).toBeUndefined();
    expect(initialOwnerLauncher(url, "submitting")).toBeUndefined();
    expect(initialOwnerLauncher(url, "entered")).toBeUndefined();
    expect(decideOwnerNavigation(origin, "launching", url).allowed).toBe(false);
    expect(
      decideOwnerNavigation(
        origin,
        "launching",
        origin + `/p/${project}/authoring`,
      ).allowed,
    ).toBe(false);
    expect(
      decideOwnerNavigation(
        origin,
        "launching",
        origin + "/auth/owner?unexpected=1",
      ).allowed,
    ).toBe(false);
    expect(decideOwnerNavigation(origin, "launching", origin + "/")).toEqual({
      allowed: false,
      state: "launching",
    });
    expect(
      decideOwnerNavigation(origin, "launching", origin + "/auth/owner"),
    ).toEqual({ allowed: true, state: "submitting" });
    expect(
      decideOwnerNavigation(origin, "submitting", origin + "/auth/owner")
        .allowed,
    ).toBe(false);
    expect(decideOwnerNavigation(origin, "submitting", url).allowed).toBe(
      false,
    );
    expect(
      decideOwnerNavigation(origin, "submitting", "https://example.invalid/")
        .allowed,
    ).toBe(false);
    expect(decideOwnerNavigation(origin, "submitting", origin + "/")).toEqual({
      allowed: true,
      state: "entered",
    });
    expect(
      decideOwnerNavigation(
        origin,
        "entered",
        origin + `/p/${project}/authoring`,
      ),
    ).toEqual({ allowed: true, state: "entered" });
    expect(decideOwnerNavigation(origin, "entered", url).allowed).toBe(false);
    expect(
      decideOwnerNavigation(origin, "entered", "https://example.invalid/")
        .allowed,
    ).toBe(false);
  });
  it("rejects missing, nonprivate, aliased and nonregular launchers without reading them", async () => {
    const { home, launcher } = await fixture();
    await chmod(home, 0o755);
    await expect(validateOwnerLauncher(home)).rejects.toThrow();
    await chmod(home, 0o700);
    await chmod(launcher, 0o644);
    await expect(validateOwnerLauncher(home)).rejects.toThrow();
    await rm(launcher);
    await expect(validateOwnerLauncher(home)).rejects.toThrow();
    await mkdir(launcher, { mode: 0o700 });
    await expect(validateOwnerLauncher(home)).rejects.toThrow();
    await rm(launcher, { recursive: true });
    const other = join(home, "other.html");
    await writeFile(other, "synthetic", { mode: 0o600 });
    await symlink(other, launcher);
    await expect(validateOwnerLauncher(home)).rejects.toThrow();
    await rm(launcher);
    await writeFile(launcher, "synthetic", { mode: 0o600 });
    const hardlink = join(home, "other-link.html");
    await link(launcher, hardlink);
    await expect(validateOwnerLauncher(home)).rejects.toThrow();
    await rm(hardlink);
    const alias = join(home, "alias");
    await symlink(home, alias);
    await expect(validateOwnerLauncher(alias)).rejects.toThrow();
    await expect(validateOwnerLauncher(home + "/.")).rejects.toThrow();
    await expect(validateOwnerLauncher("relative")).rejects.toThrow();
  });
});
