import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium } from "@playwright/test";
import {
  highlightFromVisibleRects,
  pngDimensions,
} from "../../src/highlight-geometry.mjs";

async function serve(html) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => server.close(),
  };
}

function article(frameUrl) {
  return `<!doctype html>
    <style>
      body { margin: 0; background: #eee; font: 18px sans-serif; }
      article { width: 480px; margin: 0 20px; padding: 12px 0; }
      aside, figure, iframe { display: block; margin: 12px 0; border: 0; }
      aside, figure { width: 240px; height: 48px; background: orange; }
      iframe { width: 240px; height: 48px; }
      .rail { position: absolute; top: 0; bottom: 0; right: 10px; }
      body { position: relative; }
      #sticky { position: sticky; top: 20px; }
      #sticky-wrapper { position: sticky; top: 100px; }
      #fixed-wrapper { position: fixed; top: 180px; right: 10px; }
      #partial-ad { position: absolute; top: 413px; right: 10px; }
      .spacer { height: 450px; }
    </style>
    <article>
      <h1>Coastal research</h1>
      <aside id="top-ad" aria-label="Advertisement">Advertisement</aside>
      <iframe id="labeled-frame" title="Advertisement" src="${frameUrl}"></iframe>
      <iframe id="unlabeled-frame" src="${frameUrl}"></iframe>
      <figure id="article-media" class="ad-banner">Article photograph</figure>
      <p id="sponsor">Advertisement and sponsorship fund this event.</p>
      <iframe id="embed" title="Weather report" src="${frameUrl}"></iframe>
      <div class="spacer"></div>
      <p id="passage"><span>Researchers counted nesting birds.</span></p>
      <aside id="inline-ad" aria-label="Advertisement">Advertisement</aside>
      <aside id="text-only">Advertisement</aside>
      <div class="spacer"></div>
    </article>
    <div class="rail">
      <aside id="sticky" aria-label="Advertisement">Advertisement</aside>
      <div id="sticky-wrapper">
        <iframe id="wrapped-sticky" title="Advertisement" src="${frameUrl}"></iframe>
      </div>
    </div>
    <div id="fixed-wrapper">
      <iframe id="wrapped-fixed" title="Advertisement" src="${frameUrl}"></iframe>
    </div>
    <aside id="partial-ad" aria-label="Advertisement">Advertisement</aside>`;
}

async function inspect(page) {
  return page.evaluate(() => {
    const rect = ({ left, top, width, height }) => ({
      left,
      top,
      width,
      height,
    });
    const viewport = { width: innerWidth, height: innerHeight };
    const visible = ({ left, top, width, height }) =>
      width > 0 &&
      height > 0 &&
      left >= 0 &&
      top >= 0 &&
      left + width <= viewport.width &&
      top + height <= viewport.height;
    const candidates = Array.from(
      document.querySelectorAll(
        'aside[aria-label="Advertisement"], iframe[title="Advertisement"]',
      ),
    )
      .filter((element) => {
        for (
          let ancestor = element;
          ancestor;
          ancestor = ancestor.parentElement
        ) {
          const { position } = getComputedStyle(ancestor);
          if (position === "fixed" || position === "sticky") return false;
        }
        return visible(rect(element.getBoundingClientRect()));
      })
      .map((element) => ({
        id: element.id,
        rect: rect(element.getBoundingClientRect()),
      }));
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("#passage span"));
    const frames = Array.from(document.querySelectorAll("iframe"), (frame) => ({
      id: frame.id,
      title: frame.title,
      readable: frame.contentDocument !== null,
    }));
    return {
      viewport,
      candidates,
      frames,
      quote: Array.from(range.getClientRects(), rect),
      sticky: rect(document.querySelector("#sticky").getBoundingClientRect()),
      wrappedAds: ["wrapped-sticky", "wrapped-fixed"].map((id) => {
        const element = document.getElementById(id);
        return {
          position: getComputedStyle(element).position,
          rect: rect(element.getBoundingClientRect()),
        };
      }),
      partialAd: rect(
        document.querySelector("#partial-ad").getBoundingClientRect(),
      ),
    };
  });
}

async function proveWhiteout(page, sample, expectedIds, includeQuote) {
  assert.deepEqual(
    sample.candidates.map(({ id }) => id),
    expectedIds,
  );
  const png = (await page.screenshot()).toString("base64");
  assert.deepEqual(await inspect(page), sample);
  const raster = pngDimensions(png);
  const quote = includeQuote
    ? highlightFromVisibleRects(sample.quote, sample.viewport, raster)
    : null;
  const { pixels } = highlightFromVisibleRects(
    sample.candidates.map(({ rect }) => rect),
    sample.viewport,
    raster,
  );

  const result = await page.evaluate(
    async ({ png, pixels, quote }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const readPixels = () =>
        context.getImageData(0, 0, canvas.width, canvas.height).data;
      const before = readPixels();
      context.fillStyle = "white";
      for (const { x, y, width, height } of pixels) {
        context.fillRect(x, y, width, height);
      }
      const after = readPixels();
      const contains = (rect, x, y) =>
        x >= rect.x &&
        x < rect.x + rect.width &&
        y >= rect.y &&
        y < rect.y + rect.height;
      let changedOutside = 0;
      let changedQuote = 0;
      let nonWhiteInside = 0;
      const changedInside = pixels.map(() => 0);
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const offset = (y * canvas.width + x) * 4;
          const channels = after.subarray(offset, offset + 4);
          const changed = channels.some(
            (value, index) => value !== before[offset + index],
          );
          const mask = pixels.findIndex((rect) => contains(rect, x, y));
          if (mask >= 0) {
            if (changed) changedInside[mask]++;
            if (channels.some((value) => value !== 255)) nonWhiteInside++;
          } else if (changed) {
            changedOutside++;
          }
          if (changed && quote?.pixels.some((rect) => contains(rect, x, y)))
            changedQuote++;
        }
      }
      return {
        output: canvas.toDataURL("image/png").split(",")[1],
        changedInside,
        changedOutside,
        changedQuote,
        nonWhiteInside,
      };
    },
    { png, pixels, quote },
  );
  assert.deepEqual(pngDimensions(result.output), raster);
  assert.equal(result.nonWhiteInside, 0);
  assert.ok(result.changedInside.every((count) => count > 0));
  assert.equal(result.changedOutside, 0);
  assert.equal(result.changedQuote, 0);
  const after = await inspect(page);
  assert.deepEqual(after, sample);
  if (quote) {
    assert.deepEqual(
      highlightFromVisibleRects(after.quote, after.viewport, raster),
      quote,
    );
  }
  console.log(
    JSON.stringify({
      masked: expectedIds,
      raster,
      quote,
      changedInside: result.changedInside,
      changedOutside: result.changedOutside,
      changedQuote: result.changedQuote,
    }),
  );
}

const frame = await serve(
  '<body style="background: purple; color: white">Third-party content',
);
try {
  const site = await serve(article(frame.url));
  try {
    const browser = await chromium.launch({
      channel: "chrome",
      timeout: 180_000,
    });
    try {
      console.log(`Chrome ${browser.version()}`);
      const page = await browser.newPage({
        viewport: { width: 800, height: 450 },
        deviceScaleFactor: 2,
      });
      page.setDefaultTimeout(180_000);
      await page.goto(site.url);
      const top = await inspect(page);
      assert.equal(top.sticky.top, 20);
      for (const { position, rect } of top.wrappedAds) {
        assert.equal(position, "static");
        assert.ok(rect.width > 0 && rect.height > 0);
        assert.ok(
          rect.left >= 0 && rect.left + rect.width <= top.viewport.width,
        );
        assert.ok(
          rect.top >= 0 && rect.top + rect.height <= top.viewport.height,
        );
      }
      assert.ok(
        top.partialAd.top >= 0 && top.partialAd.top < top.viewport.height,
      );
      assert.ok(top.partialAd.top + top.partialAd.height > top.viewport.height);
      assert.deepEqual(top.frames, [
        { id: "labeled-frame", title: "Advertisement", readable: false },
        { id: "unlabeled-frame", title: "", readable: false },
        { id: "embed", title: "Weather report", readable: false },
        { id: "wrapped-sticky", title: "Advertisement", readable: false },
        { id: "wrapped-fixed", title: "Advertisement", readable: false },
      ]);
      await proveWhiteout(page, top, ["top-ad", "labeled-frame"], false);
      await page.locator("#embed").evaluate((element) => {
        element.title = "Advertisement";
      });
      assert.deepEqual(
        (await inspect(page)).candidates.map(({ id }) => id),
        ["top-ad", "labeled-frame", "embed"],
        "An editorial embed with the same outer label is indistinguishable",
      );
      await page.locator("#embed").evaluate((element) => {
        element.title = "Weather report";
      });
      await page
        .locator("#passage")
        .evaluate((element) => element.scrollIntoView({ block: "center" }));
      const passage = await inspect(page);
      assert.equal(passage.sticky.top, 20);
      await proveWhiteout(page, passage, ["inline-ad"], true);
    } finally {
      await browser.close();
    }
  } finally {
    site.close();
  }
} finally {
  frame.close();
}
