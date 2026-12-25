// Runs inside the page being saved, in Chrome's isolated world (#905). It
// scrolls, reads the visible words, and puts everything back. The save window
// drives it over one port; when that port closes, for any reason, it restores.
(() => {
  if (globalThis.__veraPageAgentInstalled) return;
  globalThis.__veraPageAgentInstalled = true;

  const PORT = "vera.long-page";
  const NOWHERE = [-1e9, -1e9, 1e9, 1e9];
  const SKIP = new Set(
    "SCRIPT STYLE NOSCRIPT TEMPLATE TEXTAREA SELECT OPTION IFRAME OBJECT VIDEO AUDIO CANVAS HEAD TITLE DATALIST".split(
      " ",
    ),
  );
  const ids = new WeakMap();
  let nextId = 1;
  let state = null;

  const idOf = (node) => {
    if (!ids.has(node)) ids.set(node, nextId++);
    return ids.get(node);
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // A covered window stops painting, so a frame never waits for long.
  const frame = () =>
    Promise.race([
      new Promise((resolve) => requestAnimationFrame(resolve)),
      sleep(150),
    ]);
  const go = (y, x = 0) =>
    window.scrollTo({ left: x, top: y, behavior: "instant" });
  const scroller = () => document.scrollingElement ?? document.documentElement;
  const viewHeight = () => Math.min(innerHeight, scroller().clientHeight);
  const pageHeight = () =>
    Math.max(scroller().scrollHeight, document.documentElement.scrollHeight);
  // The same as content.js: the quick picture and this one are of one page.
  const navigationKey = () =>
    `${location.href}|${performance.timeOrigin}|${performance.getEntriesByType("navigation")[0]?.type ?? "unknown"}`;

  function shadow(element) {
    try {
      return chrome.dom.openOrClosedShadowRoot(element);
    } catch {
      return element.shadowRoot;
    }
  }

  /** Elements and text in the order the page is composed. */
  function* composed(node) {
    if (node.nodeType === 3) {
      yield node;
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      if (SKIP.has(node.tagName)) {
        if (node.tagName !== "HEAD") yield node;
        return;
      }
      yield node;
      const root = shadow(node);
      if (root) {
        yield* composed(root);
        return;
      }
      if (node.tagName === "SLOT") {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length) {
          for (const child of assigned) yield* composed(child);
          return;
        }
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling)
      yield* composed(child);
  }

  function parentOf(node) {
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  }

  function contains(element, node) {
    for (let at = node; at; at = parentOf(at)) if (at === element) return true;
    return false;
  }

  function opacityOf(element) {
    let opacity = 1;
    for (let at = element; at && opacity > 0.05; at = parentOf(at))
      opacity *= parseFloat(getComputedStyle(at).opacity);
    return opacity;
  }

  function rgba(color) {
    const match = /^rgba?\(([^)]+)\)/u.exec(color);
    if (!match) return null;
    const [r, g, b, a = 1] = match[1]
      .split(/[,/\s]+/u)
      .filter(Boolean)
      .map(parseFloat);
    return [r, g, b, a];
  }

  /** The element itself paints something you can't see through. */
  function paints(element) {
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || opacityOf(element) < 0.1)
      return false;
    if (/^(IMG|VIDEO|CANVAS|IFRAME|EMBED|OBJECT)$/u.test(element.tagName))
      return true;
    if ((rgba(style.backgroundColor)?.[3] ?? 1) > 0.5) return true;
    if (style.backgroundImage === "none") return false;
    if (/url\(/u.test(style.backgroundImage)) return true;
    // A gradient hides what is under it only when no stop is see-through.
    const stops = style.backgroundImage.match(/rgba?\([^)]+\)/gu) ?? [];
    return stops.length > 0 && stops.every((stop) => rgba(stop)[3] > 0.9);
  }

  function change(element, properties) {
    let entry = state.changed.get(element);
    if (!entry) {
      entry = { before: element.getAttribute("style"), properties: new Map() };
      state.changed.set(element, entry);
    }
    for (const [name, value] of Object.entries(properties)) {
      if (!entry.properties.has(name))
        entry.properties.set(name, [
          element.style.getPropertyValue(name),
          element.style.getPropertyPriority(name),
        ]);
      element.style.setProperty(name, value, "important");
      entry.ours ??= new Map();
      entry.ours.set(name, element.style.getPropertyValue(name));
    }
    entry.after = element.getAttribute("style");
  }

  function putBack(element, entry) {
    // Untouched by the page since: the attribute goes back letter for letter.
    if (element.getAttribute("style") === entry.after) {
      if (entry.before === null) element.removeAttribute("style");
      else element.setAttribute("style", entry.before);
      return;
    }
    // The page changed other styles meanwhile. Keep those.
    for (const [name, [value, priority]] of entry.properties) {
      if (element.style.getPropertyValue(name) !== entry.ours.get(name))
        continue;
      if (value) element.style.setProperty(name, value, priority);
      else element.style.removeProperty(name);
    }
  }

  /** `position: fixed` inside a transformed box scrolls with that box. */
  function pinnedToWindow(element) {
    for (let at = parentOf(element); at; at = parentOf(at)) {
      const style = getComputedStyle(at);
      if (
        style.transform !== "none" ||
        style.translate !== "none" ||
        style.scale !== "none" ||
        style.rotate !== "none" ||
        style.perspective !== "none" ||
        (style.filter !== "none" && at !== document.documentElement) ||
        (style.backdropFilter ?? "none") !== "none" ||
        /paint|layout|strict|content/u.test(style.contain) ||
        /transform|filter|perspective/u.test(style.willChange)
      )
        return false;
    }
    return true;
  }

  function onScreen(element) {
    const box = element.getBoundingClientRect();
    return (
      Math.min(box.right, innerWidth) - Math.max(box.left, 0) > 1 &&
      Math.min(box.bottom, innerHeight) - Math.max(box.top, 0) > 1
    );
  }

  /** Anything of `element` you can see, including children it leaves visible. */
  function shows(element) {
    const style = getComputedStyle(element);
    if (opacityOf(element) < 0.05) return false;
    if (style.visibility === "visible") return true;
    return [...element.querySelectorAll("*")].some(
      (child) => getComputedStyle(child).visibility === "visible",
    );
  }

  /** Everything held to the window, whatever it looks like. */
  function heldBoxes() {
    const fixed = [];
    const sticky = [];
    for (const element of composed(document.body)) {
      if (element.nodeType !== 1) continue;
      const { position } = getComputedStyle(element);
      if (position === "sticky") sticky.push(element);
      else if (position === "fixed" && onScreen(element) && shows(element))
        if (pinnedToWindow(element)) fixed.push(element);
    }
    return { fixed, sticky };
  }

  /** The reader can't scroll the page: a sign-in or payment box, usually. */
  function scrollLocked() {
    const root = getComputedStyle(document.documentElement).overflowY;
    const used =
      root === "visible" ? getComputedStyle(document.body).overflowY : root;
    return /^(hidden|clip)$/u.test(used) && pageHeight() > viewHeight() + 4;
  }

  const covers = (box, x, y) => {
    const rect = box.getBoundingClientRect();
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)
      return false;
    if (paints(box)) return true;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !contains(box, hit)) return false;
    for (let at = hit; at && at !== box; at = parentOf(at))
      if (paints(at)) return true;
    return false;
  };

  function coveredBy(fixed) {
    if (scrollLocked()) return true;
    let points = 0;
    for (const x of [0.3, 0.5, 0.7])
      for (const y of [0.3, 0.5, 0.7])
        if (fixed.some((box) => covers(box, innerWidth * x, innerHeight * y)))
          points++;
    return points >= 5;
  }

  /** The part of the page that scrolls, when it isn't the page itself. */
  function innerPanel() {
    const range = pageHeight() - viewHeight();
    let best = null;
    for (const element of composed(document.body)) {
      if (element.nodeType !== 1 || element === scroller()) continue;
      const hidden = element.scrollHeight - element.clientHeight;
      if (hidden < 100 || hidden <= range) continue;
      // The window already scrolls for the body in this case.
      if (
        element === document.body &&
        getComputedStyle(document.documentElement).overflowY === "visible"
      )
        continue;
      if (!/^(auto|scroll)$/u.test(getComputedStyle(element).overflowY))
        continue;
      const box = element.getBoundingClientRect();
      const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0);
      const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
      if (width <= 0 || height <= 0) continue;
      const share = (width * height) / (innerWidth * innerHeight);
      if (share > 0.4 && (!best || share > best.share))
        best = { element, share };
    }
    return best?.element ?? null;
  }

  function finishMotion() {
    for (const animation of document.getAnimations()) {
      try {
        if (!(animation.timeline instanceof DocumentTimeline)) continue;
        if (animation.playState !== "running") continue;
        const end = animation.effect?.getComputedTiming().endTime;
        if (Number.isFinite(end) && end <= 10_000) animation.finish();
        else {
          animation.pause();
          state.paused.push(animation);
        }
      } catch {
        // A page may forbid it. The picture is checked against its words.
      }
    }
  }

  /** What the visible pictures look like now, and whether any is still coming. */
  function pictureState() {
    let waiting = false;
    let y = null;
    const looks = [];
    for (const element of state.pictures) {
      if (!element.isConnected) continue;
      const box = element.getBoundingClientRect();
      if (
        box.width < 3 ||
        box.height < 3 ||
        box.bottom < -20 ||
        box.top > innerHeight + 20
      )
        continue;
      if (element.tagName === "IMG" && !element.complete) {
        waiting = true;
        y ??= Math.max(0, box.top + scrollY);
      }
      let look = `${Math.round(box.top)},${Math.round(box.height)},${element.currentSrc ?? ""}`;
      for (let at = element, up = 0; at && up < 6; at = parentOf(at), up++) {
        const style = getComputedStyle(at);
        look += `,${style.opacity},${style.filter}`;
      }
      looks.push(look);
    }
    return { waiting, y, look: looks.join(";") };
  }

  /** Waits until the pictures here have arrived and stopped changing. */
  async function picturesReady(limit) {
    state.pictures = [];
    for (const element of composed(document.body))
      if (
        element.nodeType === 1 &&
        (element.tagName === "IMG" ||
          element.tagName === "image" ||
          getComputedStyle(element).backgroundImage.includes("url("))
      )
        state.pictures.push(element);
    const end = performance.now() + limit;
    let before = pictureState();
    for (;;) {
      await sleep(90);
      const now = pictureState();
      if (!now.waiting && now.look === before.look) return { ready: true };
      if (performance.now() > end) return { ready: false, y: now.y ?? scrollY };
      before = now;
    }
  }

  const UNSPACED =
    /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]|[\ud840-\ud87f]/u;
  const wordParts = new Intl.Segmenter(undefined, { granularity: "word" });
  const letters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  /** Start and end of each word in a text node. */
  function wordsIn(text) {
    const found = [];
    for (const { 0: run, index } of text.matchAll(/[^\s\0\u200b]+/gu)) {
      if (UNSPACED.test(run)) {
        for (const part of wordParts.segment(run))
          found.push([
            index + part.index,
            index + part.index + part.segment.length,
          ]);
        continue;
      }
      let start = index;
      // A long dash with no spaces still separates two words.
      for (const dash of run.matchAll(/[\u2013\u2014]+/gu)) {
        const end = index + dash.index + dash[0].length;
        if (end < index + run.length) {
          found.push([start, end]);
          start = end;
        }
      }
      found.push([start, index + run.length]);
    }
    return found;
  }

  const sameLine = (a, b) => a.top < b.bottom - 2 && a.bottom > b.top + 2;
  const union = (a, b) => ({
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  });

  /**
   * One box for each unbroken piece of a word. A word can break over two
   * lines, and one that mixes directions can be drawn in separate places.
   */
  function boxesFor(range, node, start, end) {
    range.setStart(node, start);
    range.setEnd(node, end);
    const rects = [...range.getClientRects()].filter(
      (rect) => rect.width > 0.2 && rect.height > 0.2,
    );
    if (!rects.length) return [];
    const whole = rects.reduce(union);
    const covered = rects.reduce((sum, rect) => sum + rect.width, 0);
    if (
      rects.every((rect) => sameLine(rect, rects[0])) &&
      covered >= whole.right - whole.left - 1
    )
      return [[start, end, whole]];
    const pieces = [];
    for (const letter of letters.segment(node.data.slice(start, end))) {
      const from = start + letter.index;
      const to = from + letter.segment.length;
      range.setStart(node, from);
      range.setEnd(node, to);
      const rect = range.getClientRects()[0];
      if (!rect || !rect.height) continue;
      const last = pieces.at(-1);
      if (
        last &&
        last[1] === from &&
        sameLine(rect, last[2]) &&
        rect.left <= last[2].right + 1 &&
        rect.right >= last[2].left - 1
      ) {
        last[1] = to;
        last[2] = union(last[2], rect);
      } else pieces.push([from, to, union(rect, rect)]);
    }
    return pieces.filter(([, , box]) => box.right - box.left > 0.2);
  }

  const RTL =
    /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]|[\ud802\ud803\ud83a\ud83b]/u;
  const readsRightToLeft = (text, paragraphIsRtl) => {
    for (const character of text) {
      if (RTL.test(character)) return true;
      if (/[\p{L}\p{N}]/u.test(character)) return false;
    }
    return paragraphIsRtl;
  };

  function shownAs(text, transform) {
    const shown = text
      .replace(/\u00ad/gu, "")
      .replace(/\p{Surrogate}/gu, "\ufffd");
    if (transform === "uppercase") return shown.toLocaleUpperCase();
    if (transform === "lowercase") return shown.toLocaleLowerCase();
    if (transform.startsWith("capitalize"))
      return shown.replace(/^\P{L}*\p{L}/u, (head) => head.toLocaleUpperCase());
    return shown;
  }

  /** The white space before a word, as the page shows it. */
  function shownSpace(space, preserved) {
    if (preserved) return space.replace(/\0/gu, "").slice(-1000);
    return space
      .replace(/[^\s\u200b]/gu, "")
      .replace(/[ \t\n\r\f]+/gu, " ")
      .slice(-1000);
  }

  const inside = (box, clip) => ({
    left: Math.max(box.left, clip[0]),
    top: Math.max(box.top, clip[1]),
    right: Math.min(box.right, clip[2]),
    bottom: Math.min(box.bottom, clip[3]),
  });

  /** Every visible word on this screen, measured from the window's corner. */
  function readWords() {
    const known = new Map();
    const width = innerWidth;
    const height = viewHeight();
    const range = document.createRange();
    const words = [];
    state.live = [];
    let hidden = 0;
    let under = 0;

    function describe(element) {
      if (!element)
        return { opacity: 1, clip: NOWHERE, outer: NOWHERE, block: 0 };
      if (known.has(element)) return known.get(element);
      const style = getComputedStyle(element);
      const parent = describe(parentOf(element));
      const inline =
        /^(inline|contents|ruby)/u.test(style.display) &&
        !/^inline-(block|flex|grid|table)/u.test(style.display);
      // An absolutely placed box is only cut off by the box it is placed in.
      let clip =
        style.position === "fixed"
          ? NOWHERE
          : style.position === "absolute"
            ? parent.outer
            : parent.clip;
      if (
        element !== document.body &&
        element !== document.documentElement &&
        !inline &&
        (style.overflowX !== "visible" || style.overflowY !== "visible")
      ) {
        const box = element.getBoundingClientRect();
        clip = [
          Math.max(clip[0], box.left),
          Math.max(clip[1], box.top),
          Math.min(clip[2], box.right),
          Math.min(clip[3], box.bottom),
        ];
      }
      if (
        /rect\((0|1px)/u.test(style.clip) ||
        /inset\((50|100)%/u.test(style.clipPath)
      )
        clip = [0, 0, 0, 0];
      const color = rgba(style.webkitTextFillColor || style.color);
      const painted = style.webkitBackgroundClip === "text";
      const description = {
        opacity: parent.opacity * parseFloat(style.opacity),
        clip,
        outer:
          style.position !== "static" || style.transform !== "none"
            ? clip
            : parent.outer,
        seen:
          style.visibility === "visible" &&
          parseFloat(style.fontSize) > 1 &&
          (painted || (color?.[3] ?? 1) > 0.08),
        block: inline ? parent.block : idOf(element),
        rtlBlock: inline ? parent.rtlBlock : style.direction === "rtl",
        preserved: /^(pre|break-spaces)/u.test(style.whiteSpace),
        lines: /^pre-line/u.test(style.whiteSpace),
        transform: style.textTransform,
        color: painted ? null : color,
      };
      known.set(element, description);
      return description;
    }

    let order = 0;
    let space = "";
    let broken = false;
    for (const node of composed(document.body)) {
      order++;
      if (node.nodeType === 1) {
        if (node.tagName === "BR") broken = true;
        continue;
      }
      const text = node.data;
      if (!text) continue;
      if (!/[^\s\0\u200b]/u.test(text)) {
        space += text;
        continue;
      }
      const tail = /[\s\u200b]*$/u.exec(text)[0];
      const parent = node.parentElement ?? node.getRootNode().host;
      if (!parent) continue;
      range.selectNodeContents(node);
      const all = range.getBoundingClientRect();
      if (!all.width || !all.height || all.bottom < 0 || all.top > height) {
        space = tail;
        broken = false;
        continue;
      }
      const look = describe(parent);
      let previousEnd = 0;
      for (const [start, end] of wordsIn(text)) {
        let before =
          (previousEnd ? "" : space) + text.slice(previousEnd, start);
        previousEnd = end;
        for (const [from, to, box] of boxesFor(range, node, start, end)) {
          const between = before;
          before = "";
          if (
            box.bottom <= 0 ||
            box.top >= height ||
            box.right <= 0 ||
            box.left >= width
          )
            continue;
          if (!look.seen || look.opacity <= 0.1) {
            hidden++;
            continue;
          }
          const seen = inside(box, [
            Math.max(0, look.clip[0]),
            look.clip[1],
            Math.min(width, look.clip[2]),
            look.clip[3],
          ]);
          if (
            seen.right - seen.left < (box.right - box.left) * 0.5 ||
            seen.bottom - seen.top < (box.bottom - box.top) * 0.45
          )
            continue;
          const x = (seen.left + seen.right) / 2;
          const y = Math.min(
            height - 1,
            Math.max(0, (seen.top + seen.bottom) / 2),
          );
          let covered = false;
          for (const element of document.elementsFromPoint(x, y)) {
            if (contains(element, parent) || contains(parent, element)) break;
            if (paints(element)) {
              covered = true;
              break;
            }
          }
          if (covered) {
            under++;
            continue;
          }
          const shown = shownAs(text.slice(from, to), look.transform);
          if (!shown) continue;
          state.live.push([node, from, to, box.left, box.top]);
          words.push({
            node: idOf(node),
            offset: from,
            order,
            text: shown,
            x: seen.left,
            y: seen.top,
            width: seen.right - seen.left,
            height: seen.bottom - seen.top,
            block: look.block,
            rtl: readsRightToLeft(shown, look.rtlBlock),
            rtlBlock: look.rtlBlock,
            preserved: look.preserved,
            before: broken
              ? "\n"
              : shownSpace(between, look.preserved && !look.lines),
            color: look.color && [
              ...look.color.slice(0, 3),
              look.color[3] * look.opacity,
            ],
          });
          broken = false;
        }
      }
      space = tail;
      broken = false;
    }
    return { words, hidden, under };
  }

  /** Pictures that never hold still, so two photographs of them differ. */
  function movingBoxes() {
    return [...document.querySelectorAll("video,canvas,iframe")]
      .filter(onScreen)
      .map((element) => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { left, top, right, bottom };
      });
  }

  const identity = () => ({
    key: navigationKey(),
    width: innerWidth,
    height: innerHeight,
    view: viewHeight(),
    scale: devicePixelRatio,
    pinch: visualViewport?.scale ?? 1,
    visible: document.visibilityState === "visible",
    pageHeight: pageHeight(),
    scrollY,
  });

  function takeSelection() {
    const selection = getSelection();
    const active = document.activeElement;
    if (
      !selection?.rangeCount ||
      selection.isCollapsed ||
      active?.matches?.("input,textarea")
    )
      return null;
    const taken = {
      range: selection.getRangeAt(0).cloneRange(),
      anchor: [selection.anchorNode, selection.anchorOffset],
      focus: [selection.focusNode, selection.focusOffset],
    };
    // Selected words are drawn on a colored bar, which would be saved too.
    selection.removeAllRanges();
    return taken;
  }

  /** The words at the top of the reader's window, to bring them back there. */
  function placeMarker() {
    const range = document.createRange();
    for (const node of composed(document.body)) {
      if (node.nodeType !== 3 || !/\S/u.test(node.data)) continue;
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (!box.height || box.top < 0 || box.top > innerHeight) continue;
      let held = false;
      for (let at = parentOf(node); at && !held; at = parentOf(at))
        held = /^(fixed|sticky)$/u.test(getComputedStyle(at).position);
      if (!held) return { range, top: box.top };
    }
    return null;
  }

  async function start({ quote }) {
    if (state) restore();
    state = {
      x: scrollX,
      y: scrollY,
      key: navigationKey(),
      marker: scrollY > 0 ? placeMarker() : null,
      changed: new Map(),
      paused: [],
      pictures: [],
      live: [],
      selection: null,
      panel: null,
    };
    state.selection = takeSelection();
    const panel = innerPanel();
    if (panel) {
      state.panel = { element: panel, x: panel.scrollLeft, y: panel.scrollTop };
      panel.scrollTo({ left: 0, top: 0, behavior: "instant" });
    }
    change(document.documentElement, {
      "scroll-behavior": "auto",
      "scroll-snap-type": "none",
      "scrollbar-color": "transparent transparent",
    });
    return {
      ...identity(),
      panel: panel !== null,
      quoteBottom: quote ? quoteBottom() : null,
    };
  }

  function quoteBottom() {
    const range = state.selection?.range;
    if (!range) return null;
    const box = range.getBoundingClientRect();
    return box.height ? box.bottom + scrollY : null;
  }

  /** Walks down once so pictures that load on arrival have been asked for. */
  async function wake({ until, limit }) {
    const end = performance.now() + limit;
    const step = viewHeight() * 0.85;
    for (let y = 0; y < Math.min(until, pageHeight()); y += step) {
      if (performance.now() > end) break;
      go(y);
      await frame();
      await sleep(80);
      if (document.visibilityState !== "visible") break;
      if (coveredBy(heldBoxes().fixed)) break;
    }
    go(0);
    await frame();
    await frame();
    return identity();
  }

  async function at({ y, first, wait }) {
    go(y);
    await frame();
    await frame();
    let { fixed, sticky } = heldBoxes();
    const covered = !state.panel && coveredBy(fixed);
    let limit = viewHeight();
    if (!covered || first) {
      for (const element of sticky)
        change(element, {
          position: "relative",
          top: "auto",
          bottom: "auto",
          left: "auto",
          right: "auto",
        });
      if (first) {
        // A bar along the bottom hides words that the next screen shows.
        if (!covered && !state.panel)
          for (const box of fixed) {
            const { top } = box.getBoundingClientRect();
            if (top > innerHeight * 0.4)
              limit = Math.min(limit, Math.floor(top) - 2);
          }
      } else hide(fixed);
      const pictures = await picturesReady(wait);
      finishMotion();
      if (!first) {
        const late = heldBoxes().fixed;
        if (coveredBy(late))
          return { ...identity(), covered: true, words: [], moving: [] };
        hide(late);
      }
      await frame();
      await frame();
      const read = readWords();
      return {
        ...identity(),
        covered,
        limit,
        pictures,
        moving: movingBoxes(),
        ...read,
        // An overlay that scrolls with the page still hides what is under it.
        buried: read.under > 20 && read.under > read.words.length,
      };
    }
    return { ...identity(), covered: true, words: [], moving: [] };
  }

  function hide(boxes) {
    for (const element of boxes)
      change(element, {
        visibility: "hidden",
        opacity: "0",
        transition: "none",
      });
  }

  /** After the photograph: which words are no longer where they were read. */
  function check({ first }) {
    const range = document.createRange();
    const moved = [];
    state.live.forEach(([node, from, to, left, top], index) => {
      if (!node.isConnected || to > node.data.length) {
        moved.push(index);
        return;
      }
      range.setStart(node, from);
      range.setEnd(node, to);
      const boxes = [...range.getClientRects()].filter(
        (rect) => rect.width > 0.2 && rect.height > 0.2,
      );
      const box = boxes.length ? boxes.reduce(union) : null;
      if (
        !box ||
        Math.abs(box.left - left) > 0.5 ||
        Math.abs(box.top - top) > 0.5
      )
        moved.push(index);
    });
    const late = first ? false : heldBoxes().fixed.length > 0;
    return { ...identity(), moved, late };
  }

  /** Reading order now, for words read on different screens. */
  function order() {
    const orders = {};
    let index = 0;
    for (const node of composed(document.body)) {
      index++;
      if (node.nodeType === 3 && ids.has(node)) orders[ids.get(node)] = index;
    }
    const quote = quoteBottom();
    return { orders, quoteBottom: quote };
  }

  function restore() {
    if (!state) return { restored: true };
    const saved = state;
    state = null;
    for (const [element, entry] of [...saved.changed].reverse())
      putBack(element, entry);
    for (const animation of saved.paused) {
      try {
        if (animation.playState === "paused") animation.play();
      } catch {
        // The page removed it.
      }
    }
    // Another page now, in the same document: its place is its own.
    if (navigationKey() !== saved.key) return { restored: false };
    if (saved.selection) {
      const { anchor, focus } = saved.selection;
      const selection = getSelection();
      // Words the reader selected meanwhile are theirs to keep.
      if (
        (!selection.rangeCount || selection.isCollapsed) &&
        anchor[0].isConnected &&
        focus[0].isConnected
      )
        try {
          selection.setBaseAndExtent(...anchor, ...focus);
        } catch {
          // The page rewrote that text.
        }
    }
    if (saved.panel?.element.isConnected)
      saved.panel.element.scrollTo({
        left: saved.panel.x,
        top: saved.panel.y,
        behavior: "instant",
      });
    go(saved.y, saved.x);
    // Pictures that arrived above can push the reader's place down the page.
    if (saved.marker?.range.startContainer.isConnected) {
      const shift =
        saved.marker.range.getBoundingClientRect().top - saved.marker.top;
      if (Math.abs(shift) > 1) go(scrollY + shift, saved.x);
    }
    return { restored: true, scrollY };
  }

  const operations = { start, wake, at, check, order, restore };

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT) return;
    let open = true;
    port.onDisconnect.addListener(() => {
      open = false;
      restore();
    });
    port.onMessage.addListener(async ({ id, name, input }) => {
      let reply;
      try {
        // Nothing starts again on a page that has already been put back.
        if (!open || (name !== "start" && name !== "restore" && !state))
          throw new Error("The page was put back");
        reply = { id, ok: true, value: await operations[name](input ?? {}) };
      } catch {
        // Never the page's own words or address.
        reply = { id, ok: false };
      }
      if (open) port.postMessage(reply);
      else restore();
    });
  });
})();
