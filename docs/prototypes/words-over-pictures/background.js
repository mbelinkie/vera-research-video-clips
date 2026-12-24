// THROWAWAY TEST. No network requests. Result goes to done.html, which saves a file.
const GAP = 550; // Chrome allows two pictures a second
let last = 0, busy = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const badge = (t, c = "#1a5fb4") => { chrome.action.setBadgeText({ text: t }); chrome.action.setBadgeBackgroundColor({ color: c }); };
async function inPage(tabId, name, ...args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: (n, a) => globalThis.__vwl[n](...a), args: [name, args] });
  return r.result;
}
async function shot(tab) {
  const wait = GAP - (Date.now() - last); if (wait > 0) await sleep(wait);
  const now = await chrome.tabs.get(tab.id);
  if (!now.active) throw new Error("You switched tabs while the page was being saved. Nothing was saved. Click again and leave the tab in front.");
  last = Date.now();
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const after = await chrome.tabs.get(tab.id);
  if (!after.active) throw new Error("You switched tabs while the page was being saved. Nothing was saved. Click again and leave the tab in front.");
  return createImageBitmap(await (await fetch(url)).blob());
}
const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];
function db() { return new Promise((ok, no) => { const r = indexedDB.open("vwl", 1); r.onupgradeneeded = () => r.result.createObjectStore("s"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); }
async function put(v) { const d = await db(); await new Promise((ok, no) => { const t = d.transaction("s", "readwrite"); t.objectStore("s").put(v, "last"); t.oncomplete = ok; t.onerror = () => no(t.error); }); d.close(); }

async function capture(tab, mode, opts = {}) {
  const t0 = performance.now(), T = {}; const mark = (k, s) => { T[k] = Math.round((T[k] || 0) + performance.now() - s); };
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["page.js"], injectImmediately: true });
  let s = performance.now();
  const info = await inPage(tab.id, "start", mode === "short" ? 0 : mode, mode !== "short");
  mark("warm", s);
  const cap = mode === "short" ? Math.round(info.vh * 1.7) : mode; let target = Math.min(info.height, mode === "short" ? Math.round(info.vh * 1.7) : mode);
  const slices = [], report = { seams: [], notes: [], retries: 0, covered: 0, coveredText: [], clipped: 0, hidden: 0 };
  const TILE = 1500, tiles = []; let k, drawn = 0, D = 0, canvasW, blocked = false;
  const tilePx = () => Math.round(TILE * k); // whole pixels: at 125% zoom 1500 * k is not whole, and the loop below never ended
  const tileAt = (i) => { while (tiles.length <= i) tiles.push(new OffscreenCanvas(canvasW, tilePx())); return tiles[i]; };
  const draw = (bmp, srcY, y0, y1) => { // page rows y0..y1 come from bmp row srcY
    for (let y = y0; y < y1;) { const i = Math.floor(y / tilePx()), top = i * tilePx(), end = Math.min(y1, top + tilePx()); if (top / k >= target) break; tileAt(i).getContext("2d", { willReadFrequently: true }).drawImage(bmp, 0, srcY + (y - y0), bmp.width, end - y, 0, y - top, bmp.width, end - y); y = end; }
  };
  const kept = [];
  let y = 0, prev = null;
  try {
    for (let i = 0; ; i++) {
      badge(`${Math.min(99, Math.round((100 * y) / target))}%`);
      s = performance.now(); let a = await inPage(tab.id, "at", y, i === 0); mark("read", s);
      if (a.key !== info.key || a.vw !== info.vw || a.vh !== info.vh) throw new Error("The page or window changed while it was being saved. Nothing was saved. Try again.");
      s = performance.now(); let bmp = await shot(tab); mark("shoot", s);
      s = performance.now(); let c = await inPage(tab.id, "check"); mark("read", s);
      const moved = (p, q) => { const m = new Map(q.words.map((w) => [w[0] + ":" + w[1], w])); let n = 0, all = 0; for (const w of p.words) { const z = m.get(w.n + ":" + w.o); if (!z) continue; all++; if (Math.abs(z[2] - w.x) > 1 || Math.abs(z[3] - w.y) > 1) n++; } return all ? n / all : 0; };
      if (moved(a, c) > 0.03) { report.retries++; a = await inPage(tab.id, "at", y, i === 0); bmp = await shot(tab); c = await inPage(tab.id, "check"); if (moved(a, c) > 0.03) report.notes.push(`Words were still moving at ${Math.round(a.y)}`); }
      target = Math.min(a.height, cap); k = bmp.width / a.vw; canvasW = bmp.width;
      report.covered += a.stats.covered; report.clipped += a.stats.clipped; report.hidden += a.stats.hidden; report.coveredText.push(...a.stats.coveredText);
      if (!a.loaded) report.notes.push(`A picture had not loaded at ${Math.round(a.y)}`);
      s = performance.now();
      // If the page grew or shrank since the last screen, line the two up by words seen in both.
      if (prev) { const m = new Map(prev.words.map((w) => [w.n + ":" + w.o, w.y - prev.D])); const d = []; for (const w of a.words) { const z = m.get(w.n + ":" + w.o); if (z !== undefined) d.push(w.y - z); } if (d.length > 2) { const nd = median(d); if (Math.abs(nd - D) > 0.6) report.notes.push(`Page shifted ${Math.round(nd - D)} px at ${Math.round(a.y)}`); D = nd; } }
      const top = a.y - D, limit = i === 0 ? a.pin.bottomTop : a.vh;
      let from = 0;
      if (prev) { // join in a gap between lines, inside the overlap
        const lo = Math.max(top + 2, drawn / k - (prev.vh * 0.45)), hi = Math.min(prev.top + prev.limit, drawn / k);
        if (hi < lo - 3) report.notes.push(`Gap of ${Math.round(lo - hi)} px at ${Math.round(top)}`);
        let best = hi, bestN = 1e9;
        for (let q = Math.floor(hi); q >= lo; q--) { let n = 0; for (const w of prev.words) { const wy = w.y - prev.D; if (wy < q + 1 && wy + w.h > q - 1) n++; } if (n < bestN) { bestN = n; best = q; if (!n) break; } }
        from = Math.round(best * k);
        // How well do the two pictures agree around the join?
        const h = Math.min(Math.round(24 * k), from - Math.round(top * k)), sy = from - h;
        let bad = 0, all = 0;
        if (h > 4) { const A = new OffscreenCanvas(bmp.width, h).getContext("2d", { willReadFrequently: true }), B = new OffscreenCanvas(bmp.width, h).getContext("2d", { willReadFrequently: true }); A.drawImage(prev.bmp, 0, sy - Math.round(prev.top * k), bmp.width, h, 0, 0, bmp.width, h); B.drawImage(bmp, 0, sy - Math.round(top * k), bmp.width, h, 0, 0, bmp.width, h); const p = A.getImageData(0, 0, bmp.width, h).data, q = B.getImageData(0, 0, bmp.width, h).data; for (let z = 0; z < p.length; z += 12) { all++; if (Math.abs(p[z] - q[z]) + Math.abs(p[z + 1] - q[z + 1]) + Math.abs(p[z + 2] - q[z + 2]) > 60) bad++; } }
        report.seams.push({ y: best, crossing: bestN, differ: all ? +((100 * bad) / all).toFixed(1) : null });
        prev.to = from / k; prev.bmp.close();
      }
      const end = Math.min(Math.round((top + limit) * k), Math.round(target * k));
      draw(bmp, from - Math.round(top * k), from, end); drawn = end;
      mark("join", s);
      prev = { words: a.words, D, top, limit, vh: a.vh, bmp, from: from / k, to: end / k }; kept.push(prev);
      if (a.pin.blocked) { blocked = true; report.notes.push("A box covers the page, so only the first screen was saved"); break; }
      if (end >= Math.round(target * k) - 3) break;
      const next = Math.min(top + limit - Math.round(a.vh * 0.12) + D, a.height - a.vh);
      if (next <= a.y + 1 || kept.length > 60) { report.notes.push(`Stopped at ${Math.round(end / k)}`); break; }
      y = Math.round(next);
    }
    s = performance.now();
    const order = await inPage(tab.id, "order"); report.restored = await inPage(tab.id, "restore"); mark("read", s);
    prev.bmp.close();
    const H = drawn / k, list = [], seen = new Set();
    for (const p of kept) for (const w of p.words) { const cy = w.y - p.D + w.h / 2; if (cy < p.from || cy >= p.to) continue; const id = w.n + ":" + w.o; if (seen.has(id)) continue; seen.add(id); list.push({ ...w, y: w.y - p.D, ord: order[w.n] ?? w.ord }); }
    list.sort((a, b) => a.ord - b.ord || a.o - b.o);
    const words = list.map((w, i) => { const q = list[i - 1]; const sep = !q ? "" : q.b !== w.b ? "\n" : w.br ? "\n" : w.sp; return [w.t, +w.x.toFixed(2), +w.y.toFixed(2), +w.w.toFixed(2), +w.h.toFixed(2), sep, w.b, w.r]; });
    const held = +((performance.now() - t0) / 1000).toFixed(1); // the page is free again here
    const pics = [], sizes = { jpeg: 0, webp: 0, png: 0 }; let seconds;
    const cut = tiles.map((c, i) => { const h = Math.min(c.height, Math.round(H * k) - i * tilePx()); if (h >= c.height) return c; const o = new OffscreenCanvas(c.width, Math.max(1, h)); o.getContext("2d", { willReadFrequently: true }).drawImage(c, 0, 0); return o; });
    s = performance.now();
    for (const [i, c] of cut.entries()) { const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.92 }); sizes.jpeg += blob.size; pics.push({ y: (i * tilePx()) / k, h: c.height / k, blob }); }
    mark("encode", s); seconds = +((performance.now() - t0) / 1000).toFixed(1);
    if (opts.png) for (const f of ["webp", "png"]) { s = performance.now(); for (const c of cut) sizes[f] += (await c.convertToBlob({ type: "image/" + f, quality: 0.92 })).size; mark(f, s); }
    const rec = { title: info.title, url: info.url, lang: info.lang, w: info.vw, h: H, k, mode, held, seconds, times: T, pageHeight: info.height, vh: info.vh, shots: kept.length, frames: info.frames, blocked, sizes, report, words, pics, at: new Date().toISOString() };
    await put(rec);
    return rec;
  } catch (e) { try { await inPage(tab.id, "restore"); } catch { /* page is gone */ } throw e; }
}
async function run(tab, mode, opts) {
  if (busy) return; busy = true;
  try { const r = await capture(tab, mode, opts); badge("done", "#26a269"); await chrome.tabs.create({ url: "done.html", index: tab.index + 1 }); return { ok: true, seconds: r.seconds }; }
  catch (e) { badge("!", "#c01c28"); await chrome.tabs.create({ url: "done.html#" + encodeURIComponent(String(e.message || e)), index: tab.index + 1 }); return { ok: false, error: String(e.message || e) }; }
  finally { busy = false; setTimeout(() => badge(""), 8000); }
}
chrome.action.onClicked.addListener((tab) => run(tab, 8000));
chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.removeAll(() => {
  chrome.contextMenus.create({ id: "short", title: "Save the top of the page only (short)", contexts: ["action"] });
  chrome.contextMenus.create({ id: "14000", title: "Save a very long stretch (14,000)", contexts: ["action"] });
}));
chrome.contextMenus.onClicked.addListener((i, tab) => run(tab, i.menuItemId === "short" ? "short" : 14000));
