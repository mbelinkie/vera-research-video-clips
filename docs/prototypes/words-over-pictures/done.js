const $ = (i) => document.getElementById(i);
const b64 = (blob) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
(async () => {
  if (location.hash.length > 1) { $("h").textContent = "Not saved"; $("p").textContent = decodeURIComponent(location.hash.slice(1)); return; }
  const d = await new Promise((ok, no) => { const r = indexedDB.open("vwl", 1); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const rec = await new Promise((ok) => { const q = d.transaction("s").objectStore("s").get("last"); q.onsuccess = () => ok(q.result); });
  if (!rec) { $("h").textContent = "Nothing saved yet"; return; }
  const pics = []; for (const p of rec.pics) pics.push({ y: p.y, h: p.h, src: await b64(p.blob) });
  const tpl = await (await fetch(chrome.runtime.getURL("viewer.html"))).text();
  const html = tpl.replace("/*DATA*/", () => JSON.stringify({ ...rec, pics }).replace(/</g, "\\u003c"));
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const name = (rec.title || "page").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) + " - words over picture.html";
  const save = () => { const a = document.createElement("a"); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove(); };
  save();
  $("h").textContent = "Done. Page saved.";
  $("p").textContent = `“${name}” is in your Downloads folder (${(html.length / 1048576).toFixed(1)} MB, ${rec.words.length.toLocaleString()} words, ${rec.seconds} seconds). Open it to try selecting words.` + (rec.blocked ? " A box was covering the page, so only the first screen was saved." : "");
  $("b").hidden = false; $("b").onclick = save;
})();
