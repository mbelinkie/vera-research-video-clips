// The video source, from opening a video to a saved clip, in the running app
// (#794): every control is used on the real cloud API with synthetic data, and
// what should persist is read again after a reload. No request leaves the
// machine and YouTube is a stand-in player.
//   npm run build:web
//   node scripts/capture-video-recheck.mjs [group name filter] [--all]
// Pictures and report.json go to out/video-recheck. A failed row exits 1. The pictures are evidence for a person to look at, not an
// automatic pass.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { profiles } from "./research-composition.mjs";
import {
  api,
  inPlayer,
  LOCAL_TITLE,
  localReady,
  openAppPage,
  openLocal,
  openSources,
  openVideo,
  settle,
  startPendingVideoHost,
  startVideoHost,
  videoReady,
  WAIT,
} from "./video-recheck-app.mjs";
import { LAUNCH_ARGS } from "./visual-fidelity-capture.mjs";

const out = "out/video-recheck";
const only = process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "";
const rows = [];
await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  args: LAUNCH_ARGS,
  executablePath: process.env.VERA_VIDEO_RECHECK_CHROMIUM,
});

async function until(read, accept, label) {
  let value;
  for (const end = Date.now() + 8_000; Date.now() < end;) {
    value = await read();
    if (accept(value)) return value;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`${label}: saw ${JSON.stringify(value)}`);
}
const visible = (locator) => locator.first().waitFor({ timeout: 8_000 });
const gone = (locator) =>
  until(
    () => locator.count(),
    (count) => count === 0,
    `still there: ${locator}`,
  );
const focused = (locator) =>
  until(
    () => locator.evaluate((node) => node === document.activeElement),
    Boolean,
    `focus is not on ${locator}`,
  );

/** One group of rows: its own page, and `check` for each row. */
const groups = [];
function group(name, options, run) {
  if (name.includes(only)) groups.push({ name, options, run });
}

function parts(page) {
  const rail = page.getByRole("complementary", { name: "Player" });
  const tools = rail.locator('[data-f="tools"]');
  const list = rail.locator('[data-f="list"]');
  return {
    rail,
    tools,
    list,
    cards: list.locator("[data-open]"),
    text: page.locator('.video-transcript [data-text="1"]'),
    /** Where a word is on screen: the text is drawn in runs, not words. */
    word: (word) =>
      page
        .locator('.video-transcript [data-text="1"]')
        .evaluate((root, wanted) => {
          const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          for (let node = walk.nextNode(); node; node = walk.nextNode()) {
            const start = node.data.indexOf(wanted);
            if (start < 0) continue;
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + wanted.length);
            node.parentElement.scrollIntoView({ block: "center" });
            const { x, y, width, height } = range.getBoundingClientRect();
            return { x, y, width, height };
          }
          throw new Error(`${wanted} is not in the transcript`);
        }, word),
    search: page.getByRole("textbox", { name: "Search transcript" }),
    scrub: rail.getByRole("slider", { name: "Seek" }),
    inTime: tools.getByRole("textbox", { name: /^In time/ }),
    outTime: tools.getByRole("textbox", { name: /^Out time/ }),
    speech: rail.getByLabel("Speech status"),
    topics: rail.getByLabel("Topics"),
    context: rail.getByLabel("Context (optional)"),
    log: tools.locator('[data-f="log"]'),
    at: () =>
      rail.getByRole("slider", { name: "Seek" }).getAttribute("aria-valuetext"),
  };
}
const values = async ({ inTime, outTime }) => [
  await inTime.inputValue(),
  await outTime.inputValue(),
];

/** A clip's In and Out as its Library detail shows them. */
async function rangeIn(detail) {
  const text = await detail.innerText();
  return text.match(/In\s+([\d:.]+)\s+Out\s+([\d:.]+)/).slice(1);
}
async function library(page, name) {
  await page
    .getByRole("navigation", { name: "Research" })
    .locator('[data-restab="library"]')
    .click();
  const region = page.getByRole("region", { name: "Research library" });
  await region.getByRole("option", { name }).first().click();
  const detail = region.locator('section[aria-label="Library item detail"]');
  await detail.waitFor(WAIT);
  return detail;
}

// ------------------------------------------------------------- the look

for (const desktop of [false, true])
  for (const role of ["producer", "viewer"]) {
    const who = `${desktop ? "desktop" : "web"}-${role}`;
    group(
      `look-${who}`,
      { desktop, role },
      async ({ page, app, check, snap }) => {
        const each = async (name, prepare, show) => {
          await page.setViewportSize(profiles["1280x800"]);
          await page.evaluate(() => (document.documentElement.style.zoom = ""));
          await prepare();
          for (const [profile, size] of Object.entries(profiles))
            await check(`${name} fits`, profile, async () => {
              await page.setViewportSize(size);
              await page.evaluate((large) => {
                document.documentElement.style.zoom = large ? "1.25" : "";
                scrollTo(0, 0);
              }, size.largeText);
              await show?.();
              await snap(`${name}-${who}-${profile}`);
              const wide = await page.evaluate(
                () => document.documentElement.scrollWidth - innerWidth,
              );
              assert.ok(
                wide <= 2,
                `the page is ${wide}px wider than the window`,
              );
            });
        };
        await each("video", () => openVideo(page, app, desktop));
        await each("clip", async () => {
          const { text } = parts(page);
          await text.focus();
          for (let n = 0; n < 9; n++)
            await page.keyboard.press("Shift+ArrowRight");
          await parts(page).tools.waitFor(WAIT);
        });
        const lower = parts(page).context;
        await each(
          "clip-form",
          () => lower.waitFor(WAIT),
          () => lower.scrollIntoViewIfNeeded(),
        );
        await each("local", () => openLocal(page, app, desktop));
        const form = page.getByRole("button", {
          name: "Log clip",
          exact: true,
        });
        await each(
          "local-form",
          async () => undefined,
          () =>
            role === "viewer"
              ? page.mouse.wheel(0, 3000)
              : form.scrollIntoViewIfNeeded(),
        );
      },
    );
  }

// ------------------------------------------------------ the video source

const SAVED = /plant early, plant on the west/i;

for (const [desktop, role] of [
  [false, "producer"],
  [false, "editor"],
  [false, "researcher"],
  [true, "producer"],
  [true, "editor"],
])
  group(
    `video-${desktop ? "desktop" : "web"}-${role}`,
    { desktop, role },
    async ({ page, app, context, check, snap }) => {
      const p = parts(page);
      const back = page.getByRole("button", { name: /^← Sources/ });
      const why = page.locator('[data-f="why"]');
      const whyPop = page.locator('[data-f="whypop"]');
      const again = async () => {
        await page.reload();
        await openVideo(page, app, desktop);
      };
      const clear = async () => {
        if (await p.tools.count())
          await p.tools.getByRole("button", { name: "Clear" }).click();
        await gone(p.tools);
      };
      const setRange = async (from, to) => {
        await clear();
        await inPlayer(page, () => window.recheckPlayer.pauseVideo());
        for (const [button, seconds] of [
          ["Mark In at playhead", from],
          ["Mark Out at playhead", to],
        ]) {
          await p.scrub.focus();
          await page.keyboard.press("Home");
          // Desktop's player answers by message, and a key pressed before the
          // answer counts from the old time. So let each step settle.
          const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.0 `;
          for (let n = 0; n < 60; n++) {
            await page.waitForTimeout(desktop ? 60 : 0);
            if ((await p.at()).startsWith(clock)) break;
            await page.keyboard.press("ArrowRight");
          }
          assert.ok((await p.at()).startsWith(clock), clock);
          await p.rail.getByRole("button", { name: button }).click();
        }
      };
      await openVideo(page, app, desktop);

      await check("← Sources, focus returns to the row", async () => {
        await back.click();
        await focused(page.getByRole("button", { name: /^Cooling cities/ }));
        await page.keyboard.press("Enter");
        await videoReady(page);
      });
      await check("Why this?: show, Escape, Cancel", async () => {
        await why.click();
        await visible(whyPop.getByText("Main explainer for the cooling"));
        await snap("why");
        await page.keyboard.press("Escape");
        await gone(whyPop);
        await focused(why);
        await why.click();
        await whyPop.getByRole("button", { name: "Edit" }).click();
        await page.locator('[data-f="whytext"]').fill("Not kept");
        await whyPop.getByRole("button", { name: "Cancel" }).click();
        await page.keyboard.press("Escape");
        await gone(whyPop);
        assert.doesNotMatch(await why.innerText(), /Not kept/);
      });
      await check("Why this?: edit, save, reload", async () => {
        await why.click();
        await whyPop.getByRole("button", { name: "Edit" }).click();
        await page.locator('[data-f="whytext"]').fill("Opens the roofs story");
        await snap("why-edit");
        await page.locator('[data-f="whysave"]').click();
        await visible(why.getByText("Opens the roofs story"));
        await page.keyboard.press("Escape");
        await gone(whyPop);
        await focused(why);
        await again();
        await visible(why.getByText("Opens the roofs story"));
        await snap("why-after-reload");
      });
      await check(
        "Search, Next, Previous, Enter, no match, Escape",
        async () => {
          await p.search.fill("canopy");
          await visible(page.getByText("1 of 3"));
          await page.getByRole("button", { name: "Next match" }).click();
          await visible(page.getByText("2 of 3"));
          await page.getByRole("button", { name: "Previous match" }).click();
          await visible(page.getByText("1 of 3"));
          await p.search.press("Enter");
          await visible(page.getByText("2 of 3"));
          await snap("search");
          await p.search.fill("zebra");
          await visible(page.getByText("None"));
          await p.search.press("Escape");
          await focused(p.text);
          await p.search.fill("");
        },
      );
      await check("Keyword chips step through every mention", async () => {
        const chip = page.locator('[data-kw="Canopy"]');
        for (const count of ["1/3", "2/3", "3/3", "1/3"]) {
          await chip.click();
          await until(
            () => chip.innerText(),
            (text) => text.includes(count),
            count,
          );
        }
        await focused(chip);
      });
      await check("Click a word: it plays from there", async () => {
        const box = await p.word("instruments");
        await page.mouse.click(box.x + 8, box.y + box.height / 2);
        await visible(
          p.rail.getByRole("button", { name: "Pause", exact: true }),
        );
        const now = await p.at();
        assert.match(now, /^0:22\.\d of 14:22/);
        return now;
      });
      await check("Play, Pause, and seek by key and by pointer", async () => {
        await p.rail
          .getByRole("button", { name: "Pause", exact: true })
          .click();
        await p.scrub.focus();
        await page.keyboard.press("Home");
        await until(
          p.at,
          (text) => /^0:00\.0/.test(text),
          "Home seeks to start",
        );
        await page.keyboard.press("ArrowRight");
        await until(
          p.at,
          (text) => /^0:05\.0/.test(text),
          "ArrowRight seeks to 5 seconds",
        );
        const box = await p.scrub.boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        const middle = await until(
          p.at,
          (text) => /^7:/.test(text),
          "the pointer seeks to the middle",
        );
        await p.rail.getByRole("button", { name: "Play", exact: true }).click();
        await until(p.at, (text) => text !== middle, "the time runs");
        await p.rail
          .getByRole("button", { name: "Pause", exact: true })
          .click();
        // Desktop's player may still report one time it sent before pausing.
        await page.waitForTimeout(400);
        const paused = await p.at();
        await page.waitForTimeout(600);
        assert.equal(await p.at(), paused);
        return `middle ${middle}, paused ${paused}`;
      });
      await check("Mute and volume", async () => {
        const mute = p.rail.locator('[data-f="mute"]');
        await mute.click();
        await until(
          () => inPlayer(page, () => window.recheckPlayer.muted),
          Boolean,
          "muted",
        );
        await snap("muted");
        await mute.click();
        await p.rail.getByLabel("Volume").fill("30");
        await until(
          () => inPlayer(page, () => window.recheckPlayer.volume),
          (volume) => volume === 30,
          "volume",
        );
      });
      await check("Moments: jump, cue, Start clip here", async () => {
        await p.rail.locator('[data-f="momjump"]').click();
        await focused(p.list.locator('[data-f="momhead"]'));
        const cue = p.list.locator('[data-f="momcue"]').first();
        await cue.click();
        const cued = await p.at();
        assert.match(cued, /^1:43\.0/);
        await snap("moments");
        await p.list.locator('[data-f="startclip"]').first().click();
        assert.deepEqual(await values(p), ["1:43.0", ""]);
        await focused(p.list.locator('[data-f="startclip"]').first());
        await clear();
        return `cued to ${cued}`;
      });
      await check("Select words with the mouse", async () => {
        const to = await p.word("street, and");
        const from = await p.word("Plant early");
        await page.mouse.move(from.x + 3, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(to.x + 5, to.y + to.height / 2, { steps: 8 });
        await page.mouse.up();
        await visible(p.tools.getByText(SAVED));
        await snap("mouse-selection");
        await p.text.focus();
        await page.keyboard.press("Escape");
        await gone(p.tools);
      });
      await check("Select words with the keyboard, Escape clears", async () => {
        await p.text.focus();
        for (let n = 0; n < 4; n++)
          await page.keyboard.press("Shift+ArrowRight");
        await visible(p.tools);
        const range = await values(p);
        await page.keyboard.press("Escape");
        await gone(p.tools);
        await focused(p.text);
        return range.join(" – ");
      });
      await check("In and Out, steppers, typed times, a bad time", async () => {
        await setRange(100, 110);
        assert.deepEqual(await values(p), ["1:40.0", "1:50.0"]);
        for (const name of [/^In.*(earlier|back)/i, /^Out.*(later|forward)/i])
          await p.tools.getByRole("button", { name }).click();
        const stepped = await values(p);
        assert.notDeepEqual(stepped, ["1:40.0", "1:50.0"]);
        await p.inTime.fill("1:44.5");
        await p.inTime.press("Enter");
        await p.outTime.fill("banana");
        await p.outTime.press("Enter");
        await visible(p.tools.getByRole("alert"));
        assert.equal(await p.log.isDisabled(), true);
        await snap("bad-time");
        await p.outTime.fill("1:52.5");
        await p.outTime.press("Enter");
        await gone(p.tools.getByRole("alert"));
        return `stepped to ${stepped.join(" – ")}`;
      });
      await check("Preview plays In to Out and stops", async () => {
        await p.tools.locator('[data-f="preview"]').click();
        await visible(
          p.rail.getByRole("button", { name: "Pause", exact: true }),
        );
        assert.match(await p.at(), /^1:4[45]\./);
        await inPlayer(page, () => window.recheckPlayer.seekTo(152.3));
        // 1:52.5 is Out; the stand-in is moved close to it.
        await inPlayer(page, () => window.recheckPlayer.seekTo(112.3));
        await visible(
          p.rail.getByRole("button", { name: "Play", exact: true }),
        );
        const stopped = await p.at();
        assert.match(stopped, /^1:52\.5/);
        return `stopped at ${stopped}`;
      });
      await check(
        "Speech status: each option asks for what it needs",
        async () => {
          await setRange(100, 110);
          assert.equal(await p.log.isDisabled(), true);
          const seen = [];
          for (const label of [
            "Speech",
            "No speech (attest)",
            "Transcript unavailable",
          ]) {
            await p.speech.selectOption({ label });
            const described = await p.tools.locator('[data-f="desc"]').count();
            seen.push(
              `${label}: ${described ? "asks for a description" : "no description"}, log ${(await p.log.isDisabled()) ? "off" : "on"}`,
            );
            await p.speech.scrollIntoViewIfNeeded();
            await snap(`speech-${label.split(" ")[0].toLowerCase()}`);
          }
          // Words said within the range can stand in for the description.
          await setRange(75, 85);
          await p.speech.selectOption({ label: "Speech" });
          await p.rail.getByLabel(/Attach verified/).check();
          await until(() => p.log.isEnabled(), Boolean, "Log clip turns on");
          seen.push("Speech with its transcript attached: log on");
          return seen.join("; ");
        },
      );
      await check("Log a clip with no speech, reload", async () => {
        await setRange(105, 115);
        await p.speech.selectOption({ label: "No speech (attest)" });
        await p.tools.locator('[data-f="desc"]').fill("Trucks, wide shot");
        await p.log.click();
        await visible(p.rail.getByText(/^Logged to Urban Heat Research/));
        await visible(p.list.getByText("No speech · Trucks, wide shot"));
        await snap("logged-no-speech");
        await again();
        await visible(p.list.getByText("No speech · Trucks, wide shot"));
        await visible(p.list.getByText("1:45.0 – 1:55.0"));
      });
      let logged;
      await check("Copy with citation", async () => {
        const from = await p.word("Plant early");
        await page.mouse.click(from.x + 3, from.y + from.height / 2);
        await inPlayer(page, () => window.recheckPlayer.pauseVideo());
        for (let n = 0; n < 10; n++)
          await page.keyboard.press("Shift+ArrowRight");
        await visible(p.tools.getByText(/Plant early/));
        logged = await values(p);
        await p.tools.locator('[data-f="copy"]').click();
        await visible(p.rail.getByText(/copied/i));
        const copied = await page.evaluate(() =>
          navigator.clipboard.readText(),
        );
        assert.match(copied, /Plant early/);
        await snap("copied");
        return copied.replace(/\s+/g, " ");
      });
      await check("Topics, Context, Log clip", async () => {
        await p.topics.fill("Canopy, Night heat");
        await p.context.fill("Use for the closing line");
        await p.topics.scrollIntoViewIfNeeded();
        await snap("filled");
        const count = await p.cards.count();
        await p.log.click();
        await visible(p.rail.getByText(/^Logged to Urban Heat Research/));
        await until(
          () => p.cards.count(),
          (now) => now === count + 1,
          "the new clip is listed",
        );
        await snap("logged");
        return `logged ${logged.join(" – ")}`;
      });
      await check("Logged clip: plays its range, stops at Out", async () => {
        const card = p.cards.filter({ hasText: /Plant early/ }).first();
        await card.click();
        await visible(
          p.rail.getByRole("button", { name: "Pause", exact: true }),
        );
        const started = await p.at();
        assert.ok(started.startsWith(logged[0].split(".")[0]), started);
        await card.click();
        await visible(
          p.rail.getByRole("button", { name: "Play", exact: true }),
        );
        await focused(card);
        return `started at ${started}`;
      });
      await check("C logs the clip from the transcript", async () => {
        const before = await p.cards.count();
        await p.text.focus();
        for (let n = 0; n < 3; n++)
          await page.keyboard.press("Shift+ArrowRight");
        await visible(p.tools);
        await page.keyboard.press("c");
        await until(
          () => p.cards.count(),
          (now) => now === before + 1,
          "logged",
        );
      });
      await check("After logging, View in Library is offered", async () => {
        await visible(page.getByRole("button", { name: "View in Library" }));
      });
      await check("Comments: post, Escape, reload", async () => {
        const open = page.getByRole("button", { name: /comments/i }).first();
        await open.click();
        const thread = page.getByRole("dialog", { name: "Source comments" });
        await thread.getByLabel("Reply").fill("Check the August numbers.");
        await thread.getByRole("button", { name: "Post reply" }).click();
        await visible(thread.getByText("Check the August numbers."));
        await snap("comments");
        await page.keyboard.press("Escape");
        await gone(thread);
        await focused(open);
        await again();
        await page
          .getByRole("button", { name: /comments/i })
          .first()
          .click();
        await visible(thread.getByText("Check the August numbers."));
        await page.keyboard.press("Escape");
      });
      await check("Reload, reopen from Library: the exact range", async () => {
        const call = await api(context, app);
        const items = await call(
          "GET",
          `/projects/${app.sampleProject}/items?kind=clip&limit=100`,
        );
        const item = items.find(
          ({ notes }) => notes === "Use for the closing line",
        );
        assert.ok(item, "the clip is not stored");
        assert.deepEqual(item.topics, ["Canopy", "Night heat"]);
        const { startMs, endMs } = item.content;
        await page.reload();
        await openSources(page, app, desktop);
        const detail = await library(page, /Plant early/);
        await visible(detail.getByText("Night heat"));
        await snap("library");
        const shown = await rangeIn(detail);
        assert.deepEqual(shown, logged);
        await detail.getByRole("button", { name: /Play/ }).first().click();
        const stand = () =>
          inPlayer(page, () => window.recheckPlayer.getCurrentTime());
        const from = await until(stand, (at) => at > 126, "Library plays");
        assert.ok(from < 128.5, `Library plays from ${from} s`);
        return `stored ${startMs}–${endMs} ms, Library ${shown.join(" – ")}`;
      });
      await check(
        "Library's Open source goes to the clip's range",
        async () => {
          const detail = page.locator(
            'section[aria-label="Library item detail"]',
          );
          await detail.getByRole("button", { name: "Open source" }).click();
          await videoReady(page);
          await settle(page);
          await snap("from-library");
          assert.equal(
            await p.tools.count(),
            1,
            "the video opens at its start, with no range",
          );
          assert.deepEqual(await values(p), logged);
          assert.match(await p.tools.innerText(), /Plant early/);
        },
      );
    },
  );

// ------------------------------------------------------------ the Viewer

for (const desktop of [false, true])
  group(
    `reader-${desktop ? "desktop" : "web"}-viewer`,
    { desktop, role: "viewer" },
    async ({ page, app, context, check, snap }) => {
      const p = parts(page);
      await openVideo(page, app, desktop);
      await check("Why this? can be read, not edited", async () => {
        await page.locator('[data-f="why"]').click();
        const pop = page.locator('[data-f="whypop"]');
        await visible(pop.getByText("Main explainer for the cooling"));
        await snap("viewer-why");
        const edit = pop.getByRole("button", { name: "Edit" });
        if ((await edit.count()) && (await edit.isEnabled())) {
          await edit.click();
          assert.equal(await page.locator('[data-f="whytext"]').count(), 0);
        }
        await page.keyboard.press("Escape");
      });
      await check("In and Out are off, with a reason", async () => {
        const mark = p.rail.getByRole("button", {
          name: "Mark In at playhead",
        });
        assert.equal(await mark.getAttribute("aria-disabled"), "true");
        await mark.hover();
        const tip = p.rail.getByRole("tooltip");
        await visible(tip);
        await snap("viewer-in-tip");
        return tip.innerText();
      });
      await check("Words can be selected and copied, not logged", async () => {
        await p.text.focus();
        for (let n = 0; n < 6; n++)
          await page.keyboard.press("Shift+ArrowRight");
        await visible(p.tools);
        assert.equal(await p.log.isDisabled(), true);
        await visible(p.rail.getByText(/^Read-only/));
        await p.rail.getByText(/^Read-only/).scrollIntoViewIfNeeded();
        await snap("viewer-selection");
        await p.tools.locator('[data-f="copy"]').click();
        await visible(p.rail.getByText(/copied/i));
      });
      await check("A logged clip still plays", async () => {
        await p.cards.first().click();
        await visible(
          p.rail.getByRole("button", { name: "Pause", exact: true }),
        );
      });
      await check("The server refuses a Viewer's clip", async () => {
        const call = await api(context, app);
        const [source] = (
          await call("GET", `/projects/${app.sampleProject}/sources?limit=100`)
        ).filter(({ kind }) => kind === "youtube");
        await assert.rejects(
          call("POST", `/projects/${app.sampleProject}/items`, {
            kind: "clip",
            sourceId: source.id,
            idempotencyKey: "viewer-794",
            content: { startMs: 1000, endMs: 2000 },
          }),
          /: 403 /,
        );
        return "403";
      });
      await check("Local video: plays, no form", async () => {
        await openLocal(page, app, desktop);
        assert.equal(await page.getByText("Log a clip").count(), 0);
        const video = page.getByLabel("Shared video preview", { exact: true });
        const time = () => video.evaluate((element) => element.currentTime);
        assert.equal(await video.evaluate((element) => element.paused), true);
        const before = await time();
        // The player's own Play button: a press at its lower left corner.
        await video.scrollIntoViewIfNeeded();
        const { height } = await video.boundingBox();
        await video.click({ position: { x: 24, y: height - 32 } });
        await until(time, (now) => now > before + 0.5, "the clock advances");
        await snap("viewer-local-playing");
        return `${before.toFixed(1)} s to ${(await time()).toFixed(1)} s`;
      });
    },
  );

// ------------------------------------------------- other transcript states

group("states", {}, async ({ page, app, check, snap }) => {
  await check("No transcript yet", async () => {
    await openSources(page, app);
    await page.getByRole("button", { name: /^City council budget/ }).click();
    const status = page.locator(".video-transcript--status");
    await visible(status.getByText("Transcript unavailable", { exact: true }));
    await snap("no-transcript");
    return (await status.innerText()).replace(/\s+/g, " ");
  });
  await check("Marks a clip without a transcript", async () => {
    const p = parts(page);
    const mark = p.rail.getByRole("button", { name: "Mark In at playhead" });
    if ((await mark.getAttribute("aria-disabled")) === "true") {
      await mark.hover();
      return `off: ${await p.rail.getByRole("tooltip").innerText()}`;
    }
    await mark.click();
    await snap("no-transcript-draft");
    return "on";
  });
  await check("Transcript still loading", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers();
    const publication = /\/transcripts\/clip-evidence\/Rf7pT2vNc8E\?/;
    const hold = async (route) => {
      await held;
      await route.continue().catch(() => undefined);
    };
    await page.route(publication, hold);
    try {
      await openSources(page, app);
      await Promise.all([
        page.waitForRequest(publication),
        page.getByRole("button", { name: /^Cooling cities/ }).click(),
      ]);
      await visible(
        page
          .getByRole("status", { name: "Transcript" })
          .getByText("Transcript loading", { exact: true }),
      );
      await snap("transcript-loading");
    } finally {
      release();
      await page.unroute(publication, hold);
    }

    await videoReady(page);
    return "Transcript loading while the publication request is held";
  });
});

for (const desktop of [false, true])
  for (const role of ["producer", "viewer"])
    for (const [profile, size] of Object.entries(profiles))
      group(
        `states-pending-${desktop ? "desktop" : "web"}-${role}-${profile}`,
        { desktop, role, profile },
        async ({ page, app, check, snap }) => {
          await page.setViewportSize(size);
          await check(
            "Transcript pending resolves in the open source",
            profile,
            async () => {
              const { items } = await app.asOwner(
                "GET",
                `/projects/${app.sampleProject}/worklist?view=all&limit=50`,
              );
              const work = items.find(
                ({ video }) => video.youtubeVideoId === "Rf7pT2vNc8E",
              );
              assert.equal(work?.processing.state, "queued");
              assert.equal(work.activeTranscriptVersionId, undefined);

              await openSources(page, app, desktop);
              await page.evaluate((large) => {
                document.documentElement.style.zoom = large ? "1.25" : "";
              }, size.largeText);
              await page
                .getByRole("button", { name: /^Cooling cities/ })
                .click();
              const status = page.getByRole("status", { name: "Transcript" });
              await visible(
                status.getByText("Transcript pending", { exact: true }),
              );
              await visible(
                status.getByText(
                  "Captions are being prepared. They will appear here when ready.",
                  { exact: true },
                ),
              );
              const p = parts(page);
              assert.equal(await p.search.count(), 0);
              await page.evaluate(() => scrollTo(0, 0));
              await snap("queued");
              const overflow = await page.evaluate(
                () => document.documentElement.scrollWidth - innerWidth,
              );
              assert.ok(
                overflow <= 2,
                `the page is ${overflow}px wider than the window`,
              );

              const url = page.url();
              const timeOrigin = await page.evaluate(
                () => performance.timeOrigin,
              );
              await app.releaseTranscript();
              await videoReady(page);
              await gone(status);
              await p.search.fill("instruments");
              await visible(page.getByText("1 of 1", { exact: true }));
              await page.evaluate(() => scrollTo(0, 0));
              await snap("ready");
              const box = await p.word("instruments");
              await page.mouse.click(box.x + 8, box.y + box.height / 2);
              const seek = await until(
                () =>
                  inPlayer(page, () =>
                    window.recheckCalls.findLast(
                      (call) =>
                        typeof call === "number" && call >= 22 && call < 23,
                    ),
                  ),
                (seconds) => seconds !== undefined,
                "the player seeks to the transcript word",
              );
              await visible(
                p.rail.getByRole("button", { name: "Pause", exact: true }),
              );
              assert.equal(page.url(), url);
              assert.equal(
                await page.evaluate(() => performance.timeOrigin),
                timeOrigin,
              );
              await snap("search-and-seek");
              return `Queued with no active version. After release, instruments matched and played from ${seek}s without a reload.`;
            },
          );
        },
      );

// ------------------------------------------------------- the local video

for (const [desktop, role] of [
  [false, "producer"],
  [true, "producer"],
])
  group(
    `local-${desktop ? "desktop" : "web"}-${role}`,
    { desktop, role },
    async ({ page, app, context, check, snap }) => {
      const video = page.getByLabel("Shared video preview", { exact: true });
      const word = (name) =>
        page
          .getByRole("region", { name: "Local video transcript" })
          .getByRole("button", { name, exact: true })
          .first();
      const start = page.getByLabel("In (seconds)");
      const end = page.getByLabel("Out (seconds)");
      const time = () => video.evaluate((element) => element.currentTime);
      const log = page.getByRole("button", { name: "Log clip", exact: true });
      const select = async (from, to) => {
        await word(from).click();
        await word(to).click({ modifiers: ["Shift"] });
        return [await start.inputValue(), await end.inputValue()];
      };
      await openLocal(page, app, desktop);
      await check("Plays the shared preview", async () => {
        await video.evaluate((element) => {
          element.muted = true;
          return element.play();
        });
        await until(time, (now) => now > 0.2, "it plays");
        await video.evaluate((element) => element.pause());
        await snap("local-open");
      });
      await check("Select words: sets In and Out and seeks", async () => {
        const range = await select("The", "shelter");
        assert.deepEqual(range, ["4.5", "8"]);
        await until(time, (now) => Math.abs(now - 4.5) < 0.1, "it seeks to In");
        await word("shelter").scrollIntoViewIfNeeded();
        await snap("local-selection");
        return range.join(" – ");
      });
      await check("Out before In is refused", async () => {
        await start.fill("9");
        await log.click();
        await visible(page.getByRole("alert"));
        const said = await page.getByRole("alert").first().innerText();
        await log.scrollIntoViewIfNeeded();
        await snap("local-bad-range");
        return said;
      });
      await check("Title, Topics, Notes, Log clip", async () => {
        await select("The", "shelter");
        await start.fill("4.525");
        await end.fill("7.975");
        await page
          .getByLabel("Title", { exact: true })
          .first()
          .fill("Shelter shade");
        await page.getByLabel("Topics (comma separated)").fill("Bus shelter");
        await page.getByLabel("Notes", { exact: true }).fill("Use early");
        await log.scrollIntoViewIfNeeded();
        await snap("local-filled");
        await log.click();
        await visible(page.getByText("Clip saved to Library."));
        await log.scrollIntoViewIfNeeded();
        await snap("local-logged");
      });
      await check(
        "Reload: the clip is listed and plays its range",
        async () => {
          await page.reload();
          await openLocal(page, app, desktop);
          const saved = page
            .getByRole("button", { name: /Shelter shade/ })
            .first();
          await saved.scrollIntoViewIfNeeded();
          await saved.click();
          await snap("local-saved");
          const play = page.getByRole("button", { name: "Play saved range" });
          await video.evaluate((element) => (element.muted = true));
          await play.click();
          await until(time, (now) => now > 4.52 && now < 8, "it plays from In");
          const stopped = await until(
            () => video.evaluate((e) => (e.paused ? e.currentTime : undefined)),
            Boolean,
            "it stops at Out",
          );
          assert.ok(Math.abs(stopped - 7.975) < 0.35, String(stopped));
          return `stopped at ${stopped} s`;
        },
      );
      await check(
        "#825: reopen from Library after reload and play the saved range",
        async () => {
          const call = await api(context, app);
          const items = await call(
            "GET",
            `/projects/${app.sampleProject}/items?kind=clip&limit=100`,
          );
          const item = items.find(({ notes }) => notes === "Use early");
          assert.equal(item.content.startMs, 4525);
          assert.equal(item.content.endMs, 7975);
          await page.reload();
          await openSources(page, app, desktop);
          const detail = await library(page, /Shelter shade/);
          await visible(detail.getByText("Use early"));
          await snap("local-library");
          const line = await rangeIn(detail);
          await detail.getByRole("button", { name: "Open source" }).click();
          await localReady(page);
          await visible(page.getByRole("heading", { name: LOCAL_TITLE }));
          const shown = [await start.inputValue(), await end.inputValue()];
          assert.deepEqual(shown, ["4.525", "7.975"]);
          const play = page.getByRole("button", { name: "Play saved range" });
          await play.scrollIntoViewIfNeeded();
          await snap("local-from-library");
          await video.evaluate((element) => {
            element.muted = true;
            // Capture the clock before play() can advance it. The source
            // can already be cued to In, so a new seek event is optional.
            const play = element.play;
            element.play = function () {
              this.dataset.recheckPlayStart = String(this.currentTime);
              return play.call(this);
            };
          });
          await play.click();
          const began = await until(
            () => video.getAttribute("data-recheck-play-start"),
            (value) => value !== null,
            "saved range requests playback",
          );
          assert.equal(Number(began), 4.525);
          await until(
            () =>
              video.evaluate(
                (element) => !element.paused && element.currentTime,
              ),
            (now) => now > 4.525 && now < 7.975,
            "saved range advances after In",
          );
          const stopped = await until(
            () =>
              video.evaluate((element) =>
                element.paused && !element.seeking ? element.currentTime : null,
              ),
            (now) => now === 7.975,
            "saved range pauses at Out",
          );
          await snap("local-from-library-stopped");
          return `stored 4525–7975 ms, Library ${line.join(" – ")}, playback ${began}–${stopped} s`;
        },
      );
      await check(
        "A clip past the preview can be logged, says so",
        async () => {
          await select("Two", "summer");
          await log.click();
          await visible(page.getByText("Clip saved to Library."));
          const saved = page
            .getByRole("button", { name: /0:20.000–0:26.000/ })
            .first();
          await saved.click();
          const play = page.getByRole("button", { name: "Play saved range" });
          await play.scrollIntoViewIfNeeded();
          await snap("local-past-preview");
          assert.equal(await play.isDisabled(), true);
          const reason = page.getByText(/^Shared preview · 0:15\. This range/);
          await visible(reason);
          return `Play saved range is off: ${await reason.innerText()}`;
        },
      );
    },
  );

// ------------------------------------------------------------------ run

const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
const dirty = execFileSync("git", ["status", "--porcelain"], {
  encoding: "utf8",
}).trim();
const shared = groups.some(
  ({ name }) => /^(look|reader)/.test(name) || name === "states",
)
  ? startVideoHost(browser)
  : undefined;
async function runGroup({ name, options, run }, app) {
  const { context, page } = await openAppPage(browser, app, options);
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const snap = async (label) => {
    await settle(page);
    await page.screenshot({
      path: `${out}/${name.startsWith("look") ? "" : `${name}-`}${label}.png`,
    });
  };
  const check = async (label, size, act = size) => {
    const row = {
      group: name,
      row: label,
      size: act === size ? (options.profile ?? "1280x800") : size,
    };
    try {
      row.observed = (await act()) ?? "as expected";
      row.result = "PASS";
    } catch (error) {
      row.observed = String(error?.message ?? error).slice(0, 500);
      row.result = "FAIL";
      const image = `FAILED-${name}-${rows.length}.png`;
      try {
        await page.screenshot({ path: `${out}/${image}`, timeout: 5_000 });
        row.image = image;
      } catch (captureError) {
        row.captureError = String(captureError.message).slice(0, 500);
      }
    }
    rows.push(row);
  };
  try {
    await run({ page, app, context, check, snap });
    await check("No page errors", () => assert.deepEqual(errors, []));
  } catch (error) {
    await check("The group could start", () => Promise.reject(error));
  } finally {
    await context.close();
  }
}

const pendingGroups = groups.filter(({ options }) => options.profile);
const otherGroups = groups.filter(({ options }) => !options.profile);
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let next = otherGroups.shift(); next; next = otherGroups.shift()) {
      const writes = /^(video|local)/.test(next.name);
      const app = await (writes
        ? startVideoHost(
            browser,
            next.options.role === "researcher" ? ["researcher"] : undefined,
          )
        : shared);
      try {
        await runGroup(next, app);
      } finally {
        if (writes) await app.stop();
      }
    }
  }),
);

// All four windows at a size open the same queued transcript. Release only
// after every window has reached the pending check or recorded a failure.
for (const profile of Object.keys(profiles)) {
  const cases = pendingGroups.filter(
    (test) => test.options.profile === profile,
  );
  if (!cases.length) continue;
  const host = await startPendingVideoHost(
    browser,
    cases.some((test) => test.options.role === "viewer")
      ? "viewer"
      : "producer",
  );
  const ready = new Set();
  const { promise: allReady, resolve } = Promise.withResolvers();
  const arrived = (test) => {
    ready.add(test);
    if (ready.size === cases.length) resolve();
  };
  let release;
  try {
    await Promise.all(
      cases.map(async (test) => {
        const app = {
          ...host,
          releaseTranscript() {
            arrived(test);
            return (release ??= allReady.then(() => host.releaseTranscript()));
          },
        };
        try {
          await runGroup(test, app);
        } catch (error) {
          rows.push({
            group: test.name,
            row: "The group could start",
            size: profile,
            result: "FAIL",
            observed: String(error.message).slice(0, 500),
          });
        } finally {
          arrived(test);
        }
      }),
    );
  } finally {
    await host.stop();
  }
}
await (await shared)?.stop();
await browser.close();
await writeFile(
  `${out}/report.json`,
  `${JSON.stringify({ sha: sha.trim(), uncommitted: dirty, rows }, null, 2)}\n`,
);
for (const { result, group: name, row, size, observed } of rows)
  if (result === "FAIL" || process.argv.includes("--all"))
    console.log(result, name, "|", row, size, "|", observed);
console.log(
  `${rows.filter(({ result }) => result === "PASS").length} of ${rows.length} passed`,
);
if (rows.some(({ result }) => result === "FAIL")) process.exitCode = 1;
