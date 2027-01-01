import { expect, it } from "vitest";
import { rendererContentSecurityPolicy } from "./renderer-csp.ts";

it("permits WASM only for the bundled OCR worker, without remote connections or JS eval", () => {
  const policy = rendererContentSecurityPolicy(
    "/assets/pdf-ocr-worker-aB_12-xy.js",
  );
  expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(policy).toContain("connect-src data:");
  expect(policy).not.toContain("'unsafe-eval'");
  expect(policy).not.toContain("https:");
  for (const path of [
    "/",
    "/index.html",
    "/assets/other.js",
    "/assets/pdf-ocr-worker-a.js/other",
    "/assets/../pdf-ocr-worker-a.js",
    "/assets/pdf-ocr-worker-a.js.map",
  ]) {
    expect(rendererContentSecurityPolicy(path)).toBe(
      rendererContentSecurityPolicy("/"),
    );
    expect(rendererContentSecurityPolicy(path)).not.toContain(
      "wasm-unsafe-eval",
    );
  }
});
