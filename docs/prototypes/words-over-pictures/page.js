// Runs inside the page (isolated world). Moves, reads, puts back. Changes nothing for good.
(() => {
  if (globalThis.__vwl) return;
  const ids = new WeakMap(); let nextId = 1;
  const idOf = (n) => { let i = ids.get(n); if (!i) ids.set(n, (i = nextId++)); return i; };
  const touched = []; let saved = null, live = [];
  const go = (left, top) => scrollTo({ left, top, behavior: "instant" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => Promise.race([new Promise((r) => requestAnimationFrame(r)), sleep(120)]);
  const shadow = (e) => { try { return chrome.dom.openOrClosedShadowRoot(e); } catch { return e.shadowRoot; } };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT", "OPTION", "IFRAME", "OBJECT", "VIDEO", "AUDIO", "CANVAS", "HEAD", "TITLE", "DATALIST"]);
  // The page in the order it is composed (custom elements included).
  function* composed(node) {
    if (node.nodeType === 3) { yield node; return; }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      if (SKIP.has(node.tagName)) return;
      yield node;
      const s = shadow(node);
      if (s) { yield* composed(s); return; }
      if (node.tagName === "SLOT") { const a = node.assignedNodes({ flatten: true }); if (a.length) { for (const c of a) yield* composed(c); return; } }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) yield* composed(c);
  }
  const parentOf = (n) => n.assignedSlot || n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
  const set = (el, props) => { touched.push([el, el.getAttribute("style")]); for (const [k, v] of props) el.style.setProperty(k, v, "important"); };
  const alpha = (c) => { const m = /rgba?\(([^)]+)\)/.exec(c); if (!m) return 1; const p = m[1].split(/[,/\s]+/).filter(Boolean); return p.length > 3 ? parseFloat(p[3]) : 1; };
  const seen = (e) => { let o = 1; for (let q = e; q && o > 0.1; q = parentOf(q)) o *= parseFloat(getComputedStyle(q).opacity); return o > 0.1; };
  const painted = (e) => { const s = getComputedStyle(e); if (!seen(e)) return false; if (parseFloat(s.opacity) < 0.1 || s.visibility === "hidden") return false; return /^(IMG|VIDEO|CANVAS|IFRAME)$/.test(e.tagName) || alpha(s.backgroundColor) > 0.5 || (s.backgroundImage !== "none" && !/^(linear|radial)-gradient/.test(s.backgroundImage)); };

  // Sticky things go back to their place in the flow. Fixed things show on the first screen only.
  function pin(first) {
    const out = { bottomTop: innerHeight, blocked: false, box: null, hidden: 0 };
    for (const el of composed(document.body)) {
      if (el.nodeType !== 1) continue;
      const s = getComputedStyle(el);
      if (s.position === "sticky") set(el, [["position", "relative"], ["top", "auto"], ["bottom", "auto"], ["left", "auto"], ["right", "auto"]]);
      else if (s.position === "fixed") {
        const r = el.getBoundingClientRect();
        const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0), h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
        if (w <= 0 || h <= 0 || s.visibility === "hidden" || parseFloat(s.opacity) < 0.05) continue;
        if (!first) { set(el, [["visibility", "hidden"], ["opacity", "0"], ["transition", "none"]]); out.hidden++; continue; }
        const area = (w * h) / (innerWidth * innerHeight);
        const hits = [[.5, .5], [.5, .3], [.5, .7], [.3, .5], [.7, .5]].filter(([a, b]) => { const e = document.elementFromPoint(innerWidth * a, innerHeight * b); return e && (e === el || el.contains(e)); }).length;
        if (area > 0.45 && hits >= 3) { out.blocked = true; out.box = (el.innerText || "").slice(0, 160); }
        else if (r.top > innerHeight * 0.4) out.bottomTop = Math.min(out.bottomTop, Math.floor(r.top) - 40);
      }
    }
    return out;
  }
  function settle() { for (const a of document.getAnimations()) { try { const t = a.effect?.getComputedTiming(); if (t && Number.isFinite(t.endTime)) a.finish(); else a.pause(); } catch { /* leave it */ } } }
  async function pictures(ms) {
    const end = performance.now() + ms;
    for (;;) {
      const wait = [...document.images].some((i) => { if (i.complete) return false; const r = i.getBoundingClientRect(); return r.width > 2 && r.bottom > -50 && r.top < innerHeight + 50; });
      if (!wait || performance.now() > end) return !wait;
      await sleep(60);
    }
  }
  const CJK = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]|[\ud840-\ud87f]/;
  const seg = new Intl.Segmenter(undefined, { granularity: "word" }), gra = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  function pieces(t) {
    const out = [];
    for (const m of t.matchAll(/[^\s\u200b]+/g)) {
      if (CJK.test(m[0])) { for (const s of seg.segment(m[0])) out.push([m.index + s.index, m.index + s.index + s.segment.length]); continue; }
      let a = m.index; // long dashes separate words
      for (const d of m[0].matchAll(/[\u2014\u2013]+/g)) { const e = m.index + d.index + d[0].length; if (e < m.index + m[0].length) { out.push([a, e]); a = e; } }
      out.push([a, m.index + m[0].length]);
    }
    return out;
  }
  // Every visible word on this screen, in page coordinates.
  function words() {
    const info = new Map(), rg = document.createRange(), out = [], stats = { covered: 0, clipped: 0, hidden: 0, coveredText: [] };
    const vw = innerWidth, vh = innerHeight;
    const meta = (el) => {
      if (!el) return { ok: true, clip: [-1e9, -1e9, 1e9, 1e9], block: 0, op: 1 };
      let m = info.get(el); if (m) return m;
      const s = getComputedStyle(el), p = meta(parentOf(el));
      const inline = /^(inline|contents|ruby)/.test(s.display) && !/^inline-(block|flex|grid|table)/.test(s.display);
      const op = p.op * parseFloat(s.opacity);
      let clip = s.position === "fixed" ? [-1e9, -1e9, 1e9, 1e9] : p.clip;
      if (el !== document.body && el !== document.documentElement && (s.overflowX !== "visible" || s.overflowY !== "visible") && !inline) {
        const r = el.getBoundingClientRect();
        clip = [Math.max(clip[0], r.left), Math.max(clip[1], r.top), Math.min(clip[2], r.right), Math.min(clip[3], r.bottom)];
      }
      if (/rect\((0|1px)/.test(s.clip) || /inset\((50|100)%/.test(s.clipPath)) clip = [0, 0, 0, 0];
      const fill = alpha(s.webkitTextFillColor || s.color);
      m = { ok: p.ok !== null && op > 0.1, op, vis: s.visibility === "visible" && parseFloat(s.fontSize) > 1 && (fill > 0.08 || s.webkitBackgroundClip === "text"), clip, block: inline ? p.block : idOf(el), pre: /^(pre|break-spaces)/.test(s.whiteSpace), tt: s.textTransform, rtl: s.direction === "rtl" };
      info.set(el, m); return m;
    };
    const related = (e, p) => { for (let q = p; q; q = parentOf(q)) if (q === e) return true; return p.contains(e); };
    live = []; let ord = 0, gap = " ", br = false;
    for (const n of composed(document.body)) {
      ord++;
      if (n.nodeType === 1) { if (n.tagName === "BR") br = true; continue; }
      const t = n.data; if (!t) continue;
      if (!/[^\s\u200b]/.test(t)) { gap = t; continue; }
      const p = n.parentElement || n.getRootNode().host; if (!p) continue;
      rg.selectNodeContents(n);
      const all = rg.getBoundingClientRect();
      const tail = /\s+$/.exec(t);
      if (!all.width || !all.height || all.bottom < 0 || all.top > vh) { gap = tail ? tail[0] : ""; br = false; continue; }
      const m = meta(p);
      let prevEnd = 0;
      for (const [a, b] of pieces(t)) {
        const between = prevEnd ? t.slice(prevEnd, a) : gap + t.slice(0, a);
        prevEnd = b;
        rg.setStart(n, a); rg.setEnd(n, b);
        let parts = [];
        const rs = [...rg.getClientRects()].filter((r) => r.width > 0.2 && r.height > 0.2);
        if (!rs.length) continue;
        const one = (q) => [Math.min(...q.map((r) => r.left)), Math.min(...q.map((r) => r.top)), Math.max(...q.map((r) => r.right)), Math.max(...q.map((r) => r.bottom))];
        if (rs.every((r) => r.top < rs[0].bottom - 2 && r.bottom > rs[0].top + 2)) parts = [[a, b, one(rs)]];
        else { // the word is broken over two lines
          let cur = null;
          for (const g of gra.segment(t.slice(a, b))) {
            rg.setStart(n, a + g.index); rg.setEnd(n, a + g.index + g.segment.length);
            const r = rg.getClientRects()[0]; if (!r || !r.height) continue;
            if (cur && r.top < cur[2][3] - 2 && r.bottom > cur[2][1] + 2) { cur[1] = a + g.index + g.segment.length; cur[2] = [Math.min(cur[2][0], r.left), Math.min(cur[2][1], r.top), Math.max(cur[2][2], r.right), Math.max(cur[2][3], r.bottom)]; }
            else parts.push((cur = [a + g.index, a + g.index + g.segment.length, [r.left, r.top, r.right, r.bottom]]));
          }
        }
        let first = true;
        for (const [s, e, box] of parts) {
          const sep = first ? between : ""; first = false;
          if (box[3] <= 0 || box[1] >= vh || box[2] <= 0 || box[0] >= vw) continue;
          if (!m.ok || !m.vis) { stats.hidden++; continue; }
          const c = [Math.max(box[0], m.clip[0], 0), Math.max(box[1], m.clip[1]), Math.min(box[2], m.clip[2], vw), Math.min(box[3], m.clip[3])];
          if (c[2] - c[0] < (box[2] - box[0]) * 0.5 || c[3] - c[1] < (box[3] - box[1]) * 0.45) { stats.clipped++; continue; }
          const x = (c[0] + c[2]) / 2, y = Math.min(vh - 1, Math.max(0, (c[1] + c[3]) / 2));
          let cover = false;
          for (const el of document.elementsFromPoint(x, y)) { if (related(el, p)) break; if (painted(el)) { cover = true; break; } }
          let w = t.slice(s, e).replace(/\u00ad/g, "");
          if (cover) { stats.covered++; if (stats.coveredText.length < 40) stats.coveredText.push(w); continue; }
          if (m.tt === "uppercase") w = w.toLocaleUpperCase(); else if (m.tt === "lowercase") w = w.toLocaleLowerCase(); else if (m.tt === "capitalize") w = w.replace(/^\P{L}*\p{L}/u, (q) => q.toLocaleUpperCase());
          live.push([n, s, e]); out.push({ n: idOf(n), o: s, ord, t: w, x: box[0] + scrollX, y: box[1] + scrollY, w: box[2] - box[0], h: box[3] - box[1], b: m.block, sp: m.pre ? sep : /\s/.test(sep) ? " " : "", br: br ? 1 : 0, r: m.rtl ? 1 : 0 });
          br = false;
        }
      }
      gap = tail ? tail[0] : ""; br = false;
    }
    return { words: out, stats };
  }
  const key = () => `${location.href}|${performance.timeOrigin}`;
  globalThis.__vwl = {
    async start(target, warm) {
      saved = { x: scrollX, y: scrollY, key: key() };
      const overlay = innerWidth === document.documentElement.clientWidth;
      if (overlay) set(document.documentElement, [["scrollbar-width", "none"]]);
      set(document.documentElement, [["scroll-behavior", "auto"]]);
      if (warm) { // wake lazy pictures by walking down once
        for (let y = 0; y < Math.min(target, document.documentElement.scrollHeight); y += innerHeight * 0.9) { go(0, y); await frame(); await sleep(110); await pictures(500); }
      }
      go(0, 0); await frame(); await frame(); await sleep(200); settle(); await pictures(1500);
      return { vw: innerWidth, vh: innerHeight, height: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), dpr: devicePixelRatio, title: document.title, url: location.origin + location.pathname, lang: document.documentElement.lang, key: key(), frames: [...document.querySelectorAll("iframe")].filter((f) => f.getBoundingClientRect().height > 40).length };
    },
    async at(y, first) {
      go(0, y); await frame(); await frame();
      let p = pin(first); await frame();
      const loaded = await pictures(1500);
      settle(); if (!first) p.hidden += pin(false).hidden;
      await frame(); await frame();
      const w = words();
      return { y: scrollY, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, key: key(), pin: p, loaded, height: document.documentElement.scrollHeight, ...w };
    },
    check() {
      const r = document.createRange(), out = [], step = Math.max(1, Math.floor(live.length / 150));
      for (let i = 0; i < live.length; i += step) { const [n, a, b] = live[i]; if (!n.isConnected || b > n.data.length) { out.push([idOf(n), a, -1, -1]); continue; } r.setStart(n, a); r.setEnd(n, b); const q = r.getBoundingClientRect(); out.push([idOf(n), a, q.left + scrollX, q.top + scrollY]); }
      return { y: scrollY, key: key(), words: out };
    },
    order() { const o = {}; let i = 0; for (const n of composed(document.body)) { i++; if (n.nodeType === 3 && ids.has(n)) o[ids.get(n)] = i; } return o; },
    restore() {
      for (const [el, st] of touched.splice(0).reverse()) { if (st === null) el.removeAttribute("style"); else el.setAttribute("style", st); }
      for (const a of document.getAnimations()) { try { if (a.playState === "paused") a.play(); } catch { /* leave it */ } }
      if (saved) go(saved.x, saved.y);
      const r = saved && { want: saved.y, got: scrollY }; saved = null; return r;
    },
  };
})();
