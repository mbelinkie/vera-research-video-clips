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

  const lastText = new WeakMap();
  /** Lists reuse text nodes for other rows. New text is a new node to us. */
  const textId = (node) => {
    if (lastText.get(node) !== node.data) {
      lastText.set(node, node.data);
      ids.set(node, nextId++);
    }
    return ids.get(node);
  };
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
  const address = () => location.href.replace(/#.*$/u, "");

  /** Many pages change their address as you scroll. This is still that page. */
  const samePage = () =>
    address() === state.address ||
    (state.landmarks.length > 0 &&
      state.landmarks.filter((node) => node.isConnected).length * 2 >=
        state.landmarks.length);

  /** The longest pieces of text. Going to another page replaces them. */
  function findLandmarks() {
    const longest = [];
    for (const node of composed(document.body)) {
      if (node.nodeType !== 3 || node.data.trim().length < 20) continue;
      longest.push(node);
      longest.sort((a, b) => b.data.length - a.data.length);
      longest.length = Math.min(longest.length, 8);
    }
    return longest;
  }

  // The only elements that can hold a shadow root, besides custom ones.
  const HOSTS = new Set(
    "article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span".split(
      " ",
    ),
  );
  function shadow(element) {
    // Asking Chrome is slow, and a walk would ask about every element.
    const name = element.localName;
    if (!HOSTS.has(name) && !name.includes("-")) return null;
    try {
      return chrome.dom.openOrClosedShadowRoot(element);
    } catch {
      return element.shadowRoot;
    }
  }

  /** Elements and text in the order the page is composed. */
  function* composed(top) {
    // Still to visit, the next one last. One flat loop: a generator inside a
    // generator hands every node up through all of its ancestors.
    const waiting = [top];
    while (waiting.length) {
      const node = waiting.pop();
      const type = node.nodeType;
      if (type === 3) {
        yield node;
        continue;
      }
      if (type !== 1 && type !== 11) continue;
      if (type === 1) {
        if (SKIP.has(node.tagName)) {
          if (node.tagName !== "HEAD") yield node;
          continue;
        }
        yield node;
        const root = shadow(node);
        if (root) {
          waiting.push(root);
          continue;
        }
        if (node.tagName === "SLOT") {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) {
            for (const child of assigned.reverse()) waiting.push(child);
            continue;
          }
        }
      }
      for (let child = node.lastChild; child; child = child.previousSibling)
        waiting.push(child);
    }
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

  const colors = new Map();
  const swatch = new OffscreenCanvas(1, 1).getContext("2d", {
    willReadFrequently: true,
  });
  /** Any CSS color, in whatever notation the page uses, as [r, g, b, a]. */
  function rgba(color) {
    if (!colors.has(color)) {
      swatch.clearRect(0, 0, 1, 1);
      swatch.fillStyle = "rgba(0,0,0,0)";
      swatch.fillStyle = color;
      swatch.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = swatch.getImageData(0, 0, 1, 1).data;
      colors.set(color, [r, g, b, a / 255]);
    }
    return colors.get(color);
  }

  /** The element itself paints something you can't see through. */
  function paints(element, { opacity = 0.1, tint = 0.45, blur = true } = {}) {
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || opacityOf(element) < opacity)
      return false;
    if (/^(IMG|VIDEO|CANVAS|IFRAME|EMBED|OBJECT)$/u.test(element.tagName))
      return true;
    if (rgba(style.backgroundColor)[3] > tint) return true;
    if (blur && /blur/u.test(style.backdropFilter ?? "")) return true;
    if (style.backgroundImage === "none") return false;
    if (/url\(/u.test(style.backgroundImage)) return true;
    // A gradient hides what is under it only when no stop is see-through.
    const stops = style.backgroundImage.match(/[a-z]+\([^()]+\)/gu) ?? [];
    return stops.length > 0 && stops.every((stop) => rgba(stop)[3] > 0.9);
  }

  /** A fade, from see-through to solid: some of what is under it shows. */
  function fades(element) {
    const { backgroundImage, visibility } = getComputedStyle(element);
    return (
      visibility === "visible" &&
      /gradient\(/u.test(backgroundImage) &&
      (backgroundImage.match(/[a-z]+\([^()]+\)/gu) ?? []).some(
        (stop) => rgba(stop)[3] > 0.9,
      ) &&
      opacityOf(element) > 0.9
    );
  }

  function change(element, properties, changed = state.changed) {
    let entry = changed.get(element);
    if (!entry) {
      entry = { before: element.getAttribute("style"), properties: new Map() };
      changed.set(element, entry);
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

  const inBox = (rect, x, y) =>
    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

  /** What you can see of something held to the window, as boxes. */
  function visibleParts(element, depth = 0) {
    if (depth === 0 && opacityOf(element) < 0.1) return [];
    const style = getComputedStyle(element);
    if (parseFloat(style.opacity) < 0.05) return [];
    const box = element.getBoundingClientRect();
    const part = {
      left: Math.max(0, box.left),
      top: Math.max(0, box.top),
      right: Math.min(innerWidth, box.right),
      bottom: Math.min(innerHeight, box.bottom),
    };
    const shown = part.right - part.left > 1 && part.bottom - part.top > 1;
    if (shown && style.visibility === "visible") {
      const tint = rgba(style.backgroundColor)[3];
      const text = [...element.childNodes].some(
        (child) => child.nodeType === 3 && /\S/u.test(child.data),
      );
      if (
        text ||
        tint > 0.05 ||
        style.backgroundImage !== "none" ||
        parseFloat(style.borderTopWidth) > 0 ||
        SKIP.has(element.tagName) ||
        /^(IMG|INPUT|BUTTON|svg)$/u.test(element.tagName)
      )
        return [part];
    }
    if (depth > 12) return [];
    return [...(shadow(element) ?? element).children].flatMap((child) =>
      visibleParts(child, depth + 1),
    );
  }

  /** Comparison bounds include the paint outside a fixed box. */
  function paintedParts(element) {
    const parts = visibleParts(element);
    const shadow = getComputedStyle(element).boxShadow;
    if (shadow === "none") return parts;
    const box = element.getBoundingClientRect();
    const scaleX = box.width / (element.offsetWidth || box.width || 1);
    const scaleY = box.height / (element.offsetHeight || box.height || 1);
    for (const value of shadow.replace(/\([^()]*\)/gu, "").split(",")) {
      if (value.includes("inset")) continue;
      const [x, y, blur = 0, spread = 0] =
        value.match(/-?[\d.]+px/gu)?.map(parseFloat) ?? [];
      if (x === undefined || y === undefined) continue;
      const edge = 2 * blur + spread;
      parts.push({
        left: Math.max(0, box.left + (x - edge) * scaleX),
        top: Math.max(0, box.top + (y - edge) * scaleY),
        right: Math.min(innerWidth, box.right + (x + edge) * scaleX),
        bottom: Math.min(innerHeight, box.bottom + (y + edge) * scaleY),
      });
    }
    return parts;
  }

  /**
   * Behind the page, or a texture over all of it: it hides nothing, and the
   * words may need it as their background.
   */
  function isBackdrop(element, parts) {
    if (parseInt(getComputedStyle(element).zIndex, 10) < 0) return true;
    const full = parts.some(
      (part) =>
        (part.right - part.left) * (part.bottom - part.top) >
        0.85 * innerWidth * innerHeight,
    );
    if (!full) return false;
    for (const x of [0.1, 0.3, 0.5, 0.7, 0.9])
      for (const y of [0.1, 0.3, 0.5, 0.7, 0.9]) {
        const hit = document.elementFromPoint(innerWidth * x, innerHeight * y);
        if (hit && contains(element, hit)) return false;
      }
    return true;
  }

  /**
   * Whether a box is in the way of reading, as a sign-in box is. Bars along an
   * edge, side menus, and small boxes in a corner are not.
   */
  function inTheWay(element, parts) {
    if (element.matches("dialog:modal")) return true;
    return parts.some((part) => {
      const width = (part.right - part.left) / innerWidth;
      const height = (part.bottom - part.top) / innerHeight;
      const edge = (space) => space < 32;
      if ((edge(part.top) || edge(innerHeight - part.bottom)) && height <= 0.35)
        return false;
      if ((edge(part.left) || edge(innerWidth - part.right)) && width <= 0.35)
        return false;
      if (!inBox(part, innerWidth / 2, innerHeight / 2))
        return width * height > 0.2;
      return (
        width * height > 0.12 ||
        element.matches("[role=dialog],[aria-modal=true]") ||
        element.querySelector(
          "[role=dialog],[aria-modal=true],input:not([type=checkbox],[type=radio],[type=hidden])",
        ) !== null
      );
    });
  }

  /** Nothing of the page shows past this box, however far you scroll. */
  function hidesAll(element, parts) {
    if (
      !parts.some(
        (part) =>
          (part.right - part.left) * (part.bottom - part.top) >
          0.95 * innerWidth * innerHeight,
      )
    )
      return false;
    for (const x of [0.02, 0.3, 0.5, 0.7, 0.98])
      for (const y of [0.02, 0.3, 0.5, 0.7, 0.98]) {
        const solid = document
          .elementsFromPoint(innerWidth * x, innerHeight * y)
          .some(
            (hit) =>
              contains(element, hit) &&
              // The page still shows, softly, through a blur alone.
              paints(hit, { opacity: 0.9, tint: 0.9, blur: false }),
          );
        if (!solid) return false;
      }
    return true;
  }

  /**
   * Everything held to the window. `over` lists what is in the way of reading
   * but lets the page scroll, as many banners do: those are left out of the
   * picture. `blocked` means a box that can't be scrolled past, as when
   * signing in or paying comes first. That one is never taken away. The
   * same walk can list the pictures into `pictures`, for `picturesReady`.
   * Without `search`, only whether the page is locked is looked at again.
   */
  function heldBoxes(pictures, search = true) {
    const fixed = [];
    const sticky = [];
    const over = [];
    let blocked = false;
    for (const element of search ? composed(document.body) : []) {
      if (element.nodeType !== 1) continue;
      const style = getComputedStyle(element);
      const { position } = style;
      if (
        pictures &&
        (element.tagName === "IMG" ||
          element.tagName === "image" ||
          style.backgroundImage.includes("url("))
      )
        pictures.push(element);
      if (position === "sticky") sticky.push(element);
      if (
        position !== "fixed" &&
        !(element.localName === "dialog" && element.matches(":modal"))
      )
        continue;
      if (!pinnedToWindow(element)) continue;
      const parts = visibleParts(element);
      if (!parts.length || isBackdrop(element, parts)) continue;
      if (inTheWay(element, parts)) {
        if (element.matches("dialog:modal") || hidesAll(element, parts))
          blocked = true;
        else over.push(element);
      }
      fixed.push(element);
    }
    // A page can also be locked by giving it nothing to scroll.
    if (over.length && pageHeight() <= viewHeight() + 4) blocked = true;
    return { fixed, sticky, over, blocked: blocked || scrollLocked() };
  }

  /** The reader can't scroll the page: a sign-in or payment box, usually. */
  function scrollLocked() {
    const root = getComputedStyle(document.documentElement).overflowY;
    const used =
      root === "visible" ? getComputedStyle(document.body).overflowY : root;
    return /^(hidden|clip)$/u.test(used) && pageHeight() > viewHeight() + 4;
  }

  /** The part of the page that scrolls, when it isn't the page itself. */
  function innerPanel() {
    const range = pageHeight() - viewHeight();
    let best = null;
    for (const element of composed(document.body)) {
      if (element.nodeType !== 1 || element === scroller()) continue;
      const hidden = element.scrollHeight - element.clientHeight;
      const frame = element.tagName === "IFRAME" && range < innerHeight / 2;
      if (!frame && (hidden < 100 || hidden <= range)) continue;
      // The window already scrolls for the body in this case.
      if (
        element === document.body &&
        getComputedStyle(document.documentElement).overflowY === "visible"
      )
        continue;
      if (
        !frame &&
        !/^(auto|scroll)$/u.test(getComputedStyle(element).overflowY)
      )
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
        state.stale = true;
        const end = animation.effect?.getComputedTiming().endTime;
        const left = end - (animation.currentTime ?? 0);
        if (Number.isFinite(left) && left <= 2_500) animation.finish();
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
    const coming = [];
    for (const element of state.pictures) {
      if (!element.isConnected) continue;
      const box = element.getBoundingClientRect();
      if (
        box.width < 3 ||
        box.height < 3 ||
        box.bottom < -20 ||
        box.top > innerHeight + 20 ||
        // The other slides of a slideshow wait beside the window.
        box.right < -20 ||
        box.left > innerWidth + 20
      )
        continue;
      if (
        element.tagName === "IMG" &&
        !element.complete &&
        !state.late.has(element)
      ) {
        waiting = true;
        coming.push(element);
        y ??= Math.max(0, box.top + scrollY);
      }
      let look = `${Math.round(box.top)},${Math.round(box.height)},${element.currentSrc ?? ""}`;
      for (let at = element, up = 0; at && up < 6; at = parentOf(at), up++) {
        const style = getComputedStyle(at);
        look += `,${style.opacity},${style.filter}`;
      }
      looks.push(look);
    }
    return { waiting, y, coming, look: looks.join(";") };
  }

  /** Waits until the pictures here have arrived and stopped changing. */
  async function picturesReady(limit, mine, pictures) {
    state.pictures = pictures;
    const end = performance.now() + limit;
    let before = pictureState();
    for (;;) {
      await sleep(90);
      stillMine(mine);
      const now = pictureState();
      if (!now.waiting && now.look === before.look) return { ready: true };
      if (performance.now() > end) {
        // It had its chance. The next screens don't wait for it as well.
        for (const element of now.coming) state.late.add(element);
        return { ready: false, y: now.y ?? scrollY };
      }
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

  function shownAs(text, transform, startsWord) {
    const shown = text
      .replace(/\u00ad/gu, "")
      .replace(/\p{Surrogate}/gu, "\ufffd");
    if (transform === "uppercase") return shown.toLocaleUpperCase();
    if (transform === "lowercase") return shown.toLocaleLowerCase();
    if (transform.startsWith("capitalize") && startsWord)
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
    // The highest word under something held to the window.
    let underTop = Infinity;

    function describe(element) {
      if (!element)
        return {
          opacity: 1,
          clip: NOWHERE,
          outer: NOWHERE,
          block: 0,
          sharp: true,
        };
      if (known.has(element)) return known.get(element);
      const style = getComputedStyle(element);
      const parent = describe(parentOf(element));
      const boxed = !/^(inline|contents|ruby.*)$/u.test(style.display);
      // Reads on in the same line: chips, animated letters, a large initial.
      const inline =
        /^(inline|contents|ruby)/u.test(style.display) ||
        parent.chip === true ||
        (style.float !== "none" && element.textContent.trim().length <= 2);
      const blur = /blur\(([\d.]+)px\)/u.exec(style.filter);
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
        boxed &&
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
        sharp:
          parent.sharp &&
          !(blur && parseFloat(blur[1]) > parseFloat(style.fontSize) * 0.1),
        chip: inline && /^inline-(flex|grid)/u.test(style.display),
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
          if (!look.seen || !look.sharp || look.opacity <= 0.1) {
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
          let veiled = false;
          // Nearly always the word's own element is in front. Listing all that
          // lies here takes far longer, so only when something else is.
          const front = document.elementFromPoint(x, y);
          const clear =
            front && (contains(front, parent) || contains(parent, front));
          for (const element of clear ? [] : document.elementsFromPoint(x, y)) {
            if (contains(element, parent) || contains(parent, element)) break;
            // A link stretched over its card is hit here but paints elsewhere.
            const own = [...element.getClientRects()].some((rect) =>
              inBox(rect, x, y),
            );
            if (own && paints(element)) {
              covered = element;
              break;
            }
            veiled ||= own && fades(element);
          }
          if (covered) {
            // What a held box hides shows on the next screen, without the box.
            if (isHeld(covered)) underTop = Math.min(underTop, seen.top);
            else if (!isStacked(covered, parent)) under++;
            continue;
          }
          const shown = shownAs(
            text.slice(from, to),
            look.transform,
            between !== "" || look.block !== words.at(-1)?.block,
          );
          if (!shown) continue;
          state.live.push([
            node,
            from,
            to,
            box.left,
            box.top,
            text.slice(from, to),
            parent,
            look.opacity,
          ]);
          words.push({
            veiled,
            node: textId(node),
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
    return { words, hidden, under, underTop };
  }

  function isHeld(element) {
    for (let at = element; at; at = parentOf(at))
      if (getComputedStyle(at).position === "fixed") return pinnedToWindow(at);
    return false;
  }

  /** Slides lie on top of each other, in the same place. */
  function isStacked(cover, covered) {
    const box = cover.getBoundingClientRect();
    for (let at = covered; at && at !== document.body; at = parentOf(at)) {
      const other = at.getBoundingClientRect();
      if (
        !contains(at, cover) &&
        Math.abs(box.top - other.top) < 3 &&
        Math.abs(box.width - other.width) < 3 &&
        Math.abs(box.height - other.height) < 3
      )
        return true;
    }
    return false;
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
    key: `${performance.timeOrigin}`,
    address: state.address,
    same: samePage(),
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
      if (!held)
        return {
          node,
          data: node.data,
          range,
          top: box.top,
          page: pageHeight(),
        };
    }
    return null;
  }

  /** Another save has taken over, or the window closed. Move nothing. */
  function stillMine(mine) {
    if (!mine || state !== mine) throw new Error("The page was put back");
  }

  async function start({ quote }, port) {
    if (state) restore();
    state = {
      x: scrollX,
      y: scrollY,
      port,
      address: address(),
      landmarks: findLandmarks(),
      marker: scrollY > 0 ? placeMarker() : null,
      changed: new Map(),
      hidden: new Map(),
      paused: [],
      pictures: [],
      late: new Set(),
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

  /**
   * Whether anything could still arrive on scrolling down. A script can load
   * things in ways nothing here can see, so any sign of one means it could.
   */
  function mayLoadMore() {
    if (
      document.readyState !== "complete" ||
      document.querySelector("script,iframe,frame,object,embed") ||
      // An animation that runs as the page scrolls.
      document
        .getAnimations()
        .some(({ timeline }) => !(timeline instanceof DocumentTimeline))
    )
      return true;
    for (const element of composed(document.documentElement)) {
      if (element.nodeType !== 1) continue;
      if (
        element.tagName.includes("-") ||
        shadow(element) ||
        (element.tagName === "IMG" && !element.complete) ||
        element.getAttributeNames().some((name) => name.startsWith("on")) ||
        getComputedStyle(element).contentVisibility === "auto"
      )
        return true;
    }
    return false;
  }

  /** Walks down once so pictures that load on arrival have been asked for. */
  async function wake({ until, limit }) {
    const mine = state;
    if (!mayLoadMore()) return identity();
    // Looking for a box in the way reads the whole document. Do it again when
    // the page has changed, and now and then besides.
    let changed = true;
    const observer = new MutationObserver(() => (changed = true));
    // Disconnected on the way out, here or by `restore`.
    mine.observer = observer;
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    const end = performance.now() + limit;
    const step = viewHeight() * 0.85;
    for (
      let y = 0, stop = 0;
      y < Math.min(until, pageHeight());
      y += step, stop++
    ) {
      if (performance.now() > end) break;
      go(y);
      await frame();
      await frame();
      // Nothing answered this stop, so there is nothing to wait for. What only
      // arrives later is waited for, and checked, when this part is saved.
      if (changed) {
        await sleep(80);
      }
      stillMine(mine);
      if (document.visibilityState !== "visible") break;
      const look = changed || stop % 4 === 0;
      changed = false;
      if (look ? heldBoxes().blocked : scrollLocked()) break;
    }
    observer.disconnect();
    go(0);
    await frame();
    await frame();
    return identity();
  }

  async function at({ y, first, wait }) {
    const mine = state;
    if (first) showFixed(mine);
    go(y);
    await frame();
    await frame();
    stillMine(mine);
    const began = performance.now();
    const found = [];
    const { fixed: held, sticky, over, blocked } = heldBoxes(found);
    const covered = !state.panel && blocked;
    if (covered && !first)
      return { ...identity(), covered: true, words: [], moving: [] };
    for (const element of sticky)
      change(element, {
        position: "relative",
        top: "auto",
        bottom: "auto",
        left: "auto",
        right: "auto",
      });
    // The first screen keeps its bars, but not a banner over the words.
    const leaveOut = !first ? held : covered || state.panel ? [] : over;
    hide(leaveOut);
    const fixed = held.filter((element) => !leaveOut.includes(element));
    // From here on, only what the page itself changes.
    mine.stale = false;
    mine.observer?.disconnect();
    mine.observer = new MutationObserver(() => (mine.stale = true));
    mine.observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    const looked = performance.now();
    const pictures = await picturesReady(wait, mine, found);
    finishMotion();
    if (mine.observer.takeRecords().length) mine.stale = true;
    mine.observer.disconnect();
    const settled = performance.now();
    if (!first) {
      // An unchanged page needs no second search. `check` searches again after
      // the photograph in any case, and refuses a box that was missed here.
      const late = heldBoxes(undefined, mine.stale);
      if (late.blocked)
        return { ...identity(), covered: true, words: [], moving: [] };
      hide(late.fixed);
    }
    const searched = performance.now();
    await frame();
    await frame();
    stillMine(mine);
    const reading = performance.now();
    const { underTop, ...read } = readWords();
    // Milliseconds, for the timings in the save window's console.
    const took = {
      boxes: looked - began + searched - settled,
      pictures: settled - looked,
      words: performance.now() - reading,
    };
    let limit = viewHeight();
    // A box low in the window, or over some words, hides what the next screen
    // can show. End this one above it.
    if (first && !covered && !state.panel && pageHeight() > viewHeight()) {
      for (const box of fixed)
        for (const { top } of visibleParts(box))
          if (top > innerHeight * 0.4) limit = Math.min(limit, top - 2);
      if (underTop > innerHeight * 0.12) limit = Math.min(limit, underTop - 2);
    }
    return {
      ...identity(),
      covered,
      limit: Math.floor(limit),
      pictures,
      moving: movingBoxes(),
      fixed: first ? fixed.flatMap(paintedParts) : [],
      took,
      ...read,
      // An overlay that scrolls with the page still hides what is under it.
      buried: read.under > 20 && read.under > read.words.length,
    };
  }

  /** Only see-through: hiding it any other way takes away a reader's cursor. */
  function hide(boxes) {
    for (const element of boxes)
      change(element, { opacity: "0", transition: "none" }, state.hidden);
  }

  function showFixed(saved) {
    for (const [element, entry] of saved.hidden) putBack(element, entry);
    saved.hidden.clear();
  }

  /** After the photograph: which words have moved, changed or faded since. */
  function check({ first }) {
    const range = document.createRange();
    const moved = [];
    const seen = new Map();
    let fading = false;
    state.live.forEach((entry, index) => {
      const [node, from, to, left, top, text, parent, opacity] = entry;
      if (!seen.has(parent)) seen.set(parent, opacityOf(parent));
      if (Math.abs(seen.get(parent) - opacity) > 0.03) fading = true;
      if (!node.isConnected || node.data.slice(from, to) !== text) {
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
    const held = heldBoxes();
    const late =
      fading ||
      (first
        ? !state.panel && !held.blocked && held.over.length > 0
        : held.fixed.length > 0);
    return { ...identity(), moved, late };
  }

  /** Reading order now, for words read on different screens. */
  function order() {
    const orders = {};
    let index = 0;
    for (const node of composed(document.body)) {
      index++;
      if (node.nodeType === 3 && lastText.get(node) === node.data)
        orders[ids.get(node)] = index;
    }
    const quote = quoteBottom();
    // Known in size by now: it is only slow, and would be there next time.
    const coming = [...state.late].some(({ naturalWidth }) => naturalWidth > 0);
    return { orders, quoteBottom: quote, coming };
  }

  function restore() {
    if (!state) return { restored: true };
    const saved = state;
    const same = samePage();
    state = null;
    saved.observer?.disconnect();
    showFixed(saved);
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
    if (!same) return { restored: false };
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
    // Lists that reuse their rows keep the page's height, and need no help.
    if (
      saved.marker?.node.isConnected &&
      saved.marker.node.data === saved.marker.data &&
      Math.abs(pageHeight() - saved.marker.page) > 1
    ) {
      saved.marker.range.selectNodeContents(saved.marker.node);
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
      if (state?.port === port) restore();
    });
    port.onMessage.addListener(async ({ id, name, input }) => {
      let reply;
      try {
        // Nothing starts again on a page that has already been put back.
        if (!open || (name !== "start" && state?.port !== port))
          throw new Error("The page was put back");
        reply = {
          id,
          ok: true,
          value: await operations[name](input ?? {}, port),
        };
      } catch {
        // Never the page's own words or address.
        reply = { id, ok: false };
      }
      if (open) port.postMessage(reply);
      else if (state?.port === port) restore();
    });
  });
})();
