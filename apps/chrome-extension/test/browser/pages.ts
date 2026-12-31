import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";

/**
 * Synthetic pages. Every word sits on its own background color, so a test can
 * tell from the saved picture alone whether the right word is in each box.
 */
const LEVELS = [90, 145, 200, 255];

export function wordColor(index: number): [number, number, number] {
  // Neighbors differ, and so do words one line or one screen apart.
  // White, the last one, is left for the page itself.
  const mixed = (index * 37 + Math.floor(index / 63) * 11) % 63;
  return [
    LEVELS[mixed % 4]!,
    LEVELS[Math.floor(mixed / 4) % 4]!,
    LEVELS[Math.floor(mixed / 16)]!,
  ];
}

let counter = 0;
const span = (text: string) => {
  const index = counter++;
  return `<span data-w="${index}" style="background:rgb(${wordColor(index).join(",")})">${text}</span>`;
};

const LATIN =
  "the harbor lights went out and nobody near pier nine spoke for almost one whole minute while water moved under old boards".split(
    " ",
  );
const ARABIC =
  "انطفأت أضواء الميناء ولم يتكلم أحد على الرصيف لمدة دقيقة كاملة تقريبا".split(
    " ",
  );
const JAPANESE = [
  "港の",
  "明かりが",
  "消えた。",
  "だれも",
  "話さ",
  "なかった。",
];

function paragraph(words: string[], count: number, seed = 0) {
  const spans = Array.from({ length: count }, (_, index) =>
    span(words[(index * 7 + seed) % words.length]!),
  );
  return `<p>${spans.join(" ")}</p>`;
}

const article = (paragraphs: number, words = LATIN, size = 60) =>
  Array.from({ length: paragraphs }, (_, index) =>
    paragraph(words, size, index),
  ).join("\n");

const shell = (body: string, style = "", attributes = "") => `<!doctype html>
<html lang="en" ${attributes}><head><meta charset="utf-8"><title>Synthetic page</title><style>
  body { margin: 0 auto; max-width: 640px; padding: 24px; background: #fff; color: #000;
    font: 17px/1.7 "DejaVu Sans", sans-serif; }
  p { margin: 0 0 18px; }
  [data-w] { padding: 3px 0; }
  ${style}
</style></head><body>${body}</body></html>`;

const HEADER = "rgb(12,60,220)";

const pages: Record<string, () => string> = {
  short: () => shell(article(3)),
  zoom: () => shell(article(9)),
  long: () => shell(`<h1>${span("Harbor")}</h1>${article(62)}`),
  deep: () =>
    shell(
      `${article(75)}<p id="quote">${span("quoted")} ${span("words")} ${span("here")}</p>${article(12)}`,
    ),
  rtl: () => shell(article(14, ARABIC), "", 'dir="rtl"'),
  japanese: () =>
    shell(
      Array.from({ length: 14 }, (_, index) =>
        paragraph(JAPANESE, 40, index).replaceAll("</span> ", "</span>"),
      ).join(""),
    ),
  mixed: () =>
    shell(
      `<p id="apart">preنور الدين after</p>
       <p id="mixed">Call <b>Noor</b> نور الدين at pier 9 غدا مساء before noon.</p>
       <p dir="rtl" id="mixed-rtl">قال Wren Okafor إن الميناء مغلق</p>
       <p id="joined">prefixنورsuffix</p>
       <p id="faded" style="opacity:.04">vanished entirely</p>
       <p id="ghost" style="color:rgba(0,0,0,.02)">ghostly remains</p>
       <div style="position:relative"><p id="veiled">washed under paint</p>
         <div style="position:absolute;inset:0;pointer-events:none;background:linear-gradient(rgba(255,255,255,.97),#fff)"></div></div>
       <p id="light" style="color:#767676">readable gray</p>
       ${article(6)}`,
    ),
  sticky: () =>
    shell(
      `<header>${span("Masthead")}</header><nav id="float">${span("Menu")}</nav>${article(22)}`,
      `header { position: sticky; top: 0; height: 48px; background: ${HEADER}; }
       #float { position: fixed; top: 0; right: 0; width: 120px; height: 48px; background: ${HEADER}; }`,
    ),
  // One picture fades with CSS and one with a script, as they come into view.
  late: () =>
    shell(
      `${article(3)}<img class="css" alt="" data-src="/slow.svg?a">${article(4)}
       <img class="script" alt="" data-src="/slow.svg?b">${article(5)}
       <script>
       const seen = new IntersectionObserver((entries) => {
         for (const { isIntersecting, target } of entries) {
           if (!isIntersecting || target.src) continue;
           target.src = target.dataset.src;
           target.onload = () => {
             if (target.className === "css") { target.style.opacity = 1; return; }
             let step = 0;
             const timer = setInterval(() => {
               target.style.opacity = ++step / 20;
               if (step === 20) clearInterval(timer);
             }, 50);
           };
         }
       });
       document.querySelectorAll("img").forEach((image) => seen.observe(image));
       </script>`,
      `img { display: block; width: 100%; height: 700px; margin: 0 0 18px; opacity: 0; }
       .css { transition: opacity 1.4s linear; }`,
    ),
  panel: () =>
    shell(
      `<main id="panel">${article(24)}</main>`,
      `html, body { height: 100%; overflow: hidden; padding: 0; max-width: none; }
       #panel { height: 100vh; overflow-y: auto; padding: 0 40px; }`,
    ),
  // A sign-in box over a locked page, as it stands when the page opens.
  paywall: () =>
    shell(
      `${article(24)}<div id="shade"></div><div id="box" style="top: 30%">${span("Subscribe")}</div>`,
      `body { overflow: hidden; }
       #shade { position: fixed; inset: 0; background: rgba(0,0,0,.6); }
       #box { position: fixed; left: 20%; right: 20%; bottom: 30%; background: #fff; }`,
    ),
  // The same box, but only once the reader is further down. Then it locks.
  "late-paywall": () =>
    shell(
      `${article(24)}<div id="box" hidden>${span("Subscribe")}</div>
       <script>
       let visits = 0, below = false;
       addEventListener("scroll", () => {
         const now = scrollY > 1500;
         if (now && !below && ++visits === 2) { box.hidden = false; document.body.style.overflow = "hidden"; }
         below = now;
       });
       </script>`,
      `#box { position: fixed; inset: 10% 5%; background: #fff; border: 2px solid #000; }
       #box[hidden] { display: none; }`,
    ),
  bottombar: () =>
    shell(
      `${article(14)}<div id="bar">${span("Cookies")}</div>`,
      `#bar { position: fixed; left: 0; right: 0; bottom: 0; height: 90px; background: ${HEADER}; }`,
    ),
  "short-bottombar": () =>
    shell(
      `${article(1)}<footer id="bar">${span("Cookies")}</footer>`,
      `#bar { position: fixed; inset: auto 0 0; height: 90px; background: ${HEADER}; }`,
    ),
  "sparse-bottombar-ticker": () =>
    shell(
      `<p style="top:120px">${span("Harbor")}</p>
       <p style="top:60vh">${span("Lights")}</p>
       <p style="top:calc(100vh - 56px)">${span("Pier")}</p>
       <div id="ticker" aria-hidden="true"></div>
       <p style="top:calc(100vh + 185px)">${span("Boats")}</p>
       <p style="top:calc(100vh + 285px)">${span("Tide")}</p>
       <footer id="bar">Cookies</footer>
       <script>
       const ticker = document.getElementById("ticker");
       function tick(time) {
         ticker.style.backgroundPositionX = (time / 5 % 480) + "px";
         requestAnimationFrame(tick);
       }
       requestAnimationFrame(tick);
       </script>`,
      `body { position: relative; max-width: none; padding: 0; height: calc(100vh + 360px); }
       p, #ticker { position: absolute; left: 200px; }
       #ticker { top: calc(100vh + 24px); width: 480px; height: 100px;
         background: repeating-linear-gradient(90deg, #111 0 180px, #fff 180px 480px); }
       #bar { position: fixed; inset: auto 0 0; height: 90px; background: ${HEADER}; }`,
    ),
  "sparse-sidebar": () =>
    shell(
      `<aside id="side"></aside><main>${Array.from(
        { length: 16 },
        (_, index) =>
          `<section style="background:rgb(${wordColor(index).join(",")})">${span(`Pier${index}`)}</section>`,
      ).join("")}</main>`,
      `body { margin-left: 30%; max-width: 540px; }
       #side { position: fixed; inset: 0 auto 0 0; width: 25vw;
         background: repeating-linear-gradient(90deg, ${HEADER} 0 60px, #202020 60px 80px); }
       section { height: 140px; width: 380px; margin-bottom: 10px; padding-left: 24px; }`,
    ),
  // Everything a page can own that a capture could disturb.
  busy: () =>
    shell(
      `<header style="top:0;  color:red">${span("Masthead")}</header>${article(16)}
       <div id="spin"></div><p id="ticker">${span("ticker")}</p>`,
      `html { scroll-behavior: smooth; }
       header { position: sticky; height: 40px; background: #fff; }
       #spin { width: 40px; height: 40px; background: #888; animation: turn 3s linear infinite; }
       @keyframes turn { to { transform: rotate(360deg); } }`,
    ),
  // Arrives above what has been read and pushes the rest of the page down.
  shifting: () =>
    shell(
      `<div id="ad"></div>${article(20)}
       <script>
       let arrivals = 0, below = false;
       addEventListener("scroll", () => {
         const now = scrollY > 900;
         if (now && !below && ++arrivals === 2) ad.style.height = "133px";
         below = now;
       });
       </script>`,
      "#ad { height: 20px; background: #ddd; }",
    ),
};

// Things ordinary sites do. An independent attack on #905 wrote most of these.
// `plain` words have no color of their own, so `judge` can't place them.
const spans = (text: string) => text.split(" ").map(span).join(" ");
const plain = (count: number, seed = 0) =>
  Array.from(
    { length: count },
    (_, i) => LATIN[(i * 7 + seed) % LATIN.length],
  ).join(" ");
// A photograph-like picture: fine colored noise.
const PHOTO = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="700"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="4"/><feColorMatrix values="1.6 0 0 0 -.5  0 1.5 0 0 -.5  0 0 1.2 0 -.4  0 0 0 0 1"/></filter><rect width="1000" height="700" filter="url(#n)"/></svg>')}")`;
const rows = (count: number, row: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => row(index)).join("");

Object.assign(pages, {
  // --- layouts
  "a-news": () =>
    shell(
      `<header><b>${span("Gazette")}</b></header><div id="grid"><main><h1>${spans("harbor lights go dark")}</h1>${article(14)}
       <table>${rows(12, (i) => `<tr><td>${span("Pier")}</td><td>${span(String(i * 37))}</td><td>${span("tons")}</td></tr>`)}</table>
       <div id="cols">${article(6)}</div></main><aside><div id="stick">${article(2, LATIN, 30)}</div></aside></div>`,
      `body{max-width:none;padding:0} header{position:sticky;top:0;background:#fff;height:50px;z-index:5}
       #grid{display:grid;grid-template-columns:1fr 260px;gap:30px;padding:0 30px} #stick{position:sticky;top:70px}
       #cols{columns:2;column-gap:24px} td{border:1px solid #999;padding:4px 20px}`,
    ),
  "a-dark": () =>
    shell(
      `<h1>${plain(6)}</h1>${rows(20, (i) => `<p>${plain(60, i)} <a href="#">${plain(4, i)}</a></p>`)}`,
      `body{background:#111;color:#ccc;text-align:justify} a{color:#8ab4f8}`,
    ),
  "a-code": () =>
    shell(
      rows(
        8,
        (i) =>
          `<h2>${plain(4, i)}</h2><p>${plain(40, i)} <code>npm&nbsp;run</code></p><pre><code>function a${i}(x) {\n\tif (x) {\n\t\treturn x + ${i};\n\t}\n}</code></pre>`,
      ),
      `h2{text-transform:uppercase} pre{background:#eee;padding:10px;tab-size:4}`,
    ),
  // --- things in front of or behind the page
  "a-fixed-background": () =>
    shell(
      `<div id="bg"></div>${article(24)}`,
      `body{background:none} #bg{position:fixed;inset:0;z-index:-1;background:linear-gradient(#eef,#fee)}`,
    ),
  "a-grain": () =>
    shell(
      `${article(24)}<div id="grain"></div>`,
      `#grain{position:fixed;inset:0;pointer-events:none;opacity:.12;filter:contrast(.5);z-index:9;background-image:${PHOTO}}`,
    ),
  "a-bootstrap-cards": () =>
    shell(
      `<h1>${spans("our services")}</h1><div id="grid">${rows(12, () => `<div class="card"><h5>${spans("card title")}</h5>${paragraph(LATIN, 24)}<a href="#" class="btn">${spans("go somewhere")}</a></div>`)}</div>${article(4)}`,
      `body{max-width:900px} #grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:20px}
       .card{position:relative;border:1px solid #ccc;padding:14px} .btn{background:#0d6efd;color:#fff;padding:6px 12px;display:inline-block}
       .btn::after{content:"";position:absolute;inset:0;z-index:1}`,
    ),
  "a-oklch-overlay": () =>
    shell(
      `${article(2)}<div id="grid">${rows(12, () => `<div class="card">${paragraph(LATIN, 30)}<span class="hover"></span></div>`)}</div>${article(6)}`,
      `.card{position:relative;padding:14px} .hover{position:absolute;inset:0;background:color-mix(in oklab, black 0%, transparent)}`,
    ),
  "a-hero-photo": () =>
    shell(
      `<section><h1>${plain(6)}</h1><p>${plain(26)}</p></section><div class="in">${article(10)}</div>`,
      `body{max-width:none;padding:0} section{height:640px;background:${PHOTO};color:#fff;padding:60px;box-sizing:border-box;text-shadow:0 0 4px #000}
       section h1{font-size:44px} .in{max-width:640px;margin:20px auto}`,
    ),
  // --- sign-in and cookie boxes
  "a-signin-soft-shade": () =>
    shell(
      `${article(24)}<div id="shade"><div id="box"><h2>Sign in to keep reading</h2><p>Members only.</p></div></div>`,
      `#shade{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center} #box{width:380px;background:#fff;padding:24px}`,
    ),
  // The same box, over a lightly tinted blur: the page still shows through.
  "a-signin-blurred": () =>
    shell(
      `${article(24)}<div id="shade"><div id="box"><h2>Sign in to keep reading</h2><p>Members only.</p></div></div>`,
      `#shade{position:fixed;inset:0;background:rgba(0,0,0,.2);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center} #box{width:380px;background:#fff;padding:24px}`,
    ),
  // The same box, over a page that can't be scrolled until you sign in.
  "a-signin-locked": () =>
    shell(
      `${article(24)}<div id="shade"><div id="box"><h2>Sign in to keep reading</h2><p>Members only.</p></div></div>`,
      `body{overflow:hidden} #shade{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center} #box{width:380px;background:#fff;padding:24px}`,
    ),
  // The page scrolls, but nothing of it can be seen.
  "a-solid-wall": () =>
    shell(
      `${article(24)}<div id="box"><h2>Subscribe to keep reading</h2><p>Members only.</p></div>`,
      `#box{position:fixed;inset:0;background:#fff;padding:24px}`,
    ),
  // The same, painted with a gradient and with a picture.
  "a-gradient-wall": () =>
    shell(
      `${article(24)}<div id="box"><h2>Subscribe to keep reading</h2><p>Members only.</p></div>`,
      `#box{position:fixed;inset:0;background:linear-gradient(#fff,rgb(230,235,250));padding:24px}`,
    ),
  "a-picture-wall": () =>
    shell(
      `${article(24)}<div id="box"><h2>Subscribe to keep reading</h2><p>Members only.</p></div>`,
      `#box{position:fixed;inset:0;background:${PHOTO} center/cover;padding:24px}`,
    ),
  // The other slides wait beside the window, where Chrome never loads them.
  "a-slides-beside": () =>
    shell(
      `${article(3)}<div id="slides">${rows(4, (i) => `<img loading="lazy" width="700" height="300" src="/stuck.svg?${i}" style="left:${i * 4000 + 4000}px">`)}</div>${article(14)}`,
      `body{overflow-x:clip} #slides{position:relative;height:300px} #slides img{position:absolute;top:0}`,
    ),
  // A picture that never arrives, tall enough to be on several screens.
  "a-stuck-picture": () =>
    shell(
      `${article(3)}<img loading="lazy" width="600" height="1500" style="display:block" src="/stuck.svg">${article(26)}`,
    ),
  // The lead picture arrives once the save is well past it.
  "a-slow-lead": () =>
    shell(
      `<img loading="lazy" width="600" height="300" style="display:block" src="/later.svg">${article(62)}<script>
       let visits=0,below=false; addEventListener("scroll",()=>{ const now=scrollY>3000; if(now&&!below&&++visits===2) fetch("/later-go"); below=now; });</script>`,
    ),
  // The third line's letters start just below the second screen, but the
  // box around them starts just above its edge.
  "a-edge-line": () =>
    shell(
      `${[85, 130, 175].map((at) => `<p class="line" style="top:calc(${at}vh - 7px)">${plain(8)}</p>`).join("")}<div style="height:200vh"></div>${article(8)}`,
      `.line{position:absolute;margin:0;line-height:30px;font-size:16px;white-space:nowrap}`,
    ),
  // Most of the first screen's words are under a bar along the bottom.
  "a-tall-bottom-bar": () =>
    shell(
      `<h1>Harbor lights</h1><div style="height:62vh;background:#def"></div>${article(16)}<div id="bar">Cookies</div>`,
      `#bar{position:fixed;left:0;right:0;bottom:0;height:32vh;background:#fff;border-top:3px solid #000}`,
    ),
  // Captions faded out under "Read more", as on many news sites.
  "a-read-more": () =>
    shell(
      `${article(6)}<div id="teaser">${rows(12, (i) => `<p>${plain(9, i)}</p>`)}<div id="fade"></div></div>${article(8)}`,
      `#teaser{position:relative;height:420px;overflow:hidden} #teaser p{margin:0 0 8px} #fade{position:absolute;inset:0;background:linear-gradient(rgba(255,255,255,.05) 2%,#fff 12%,#fff)}`,
    ),
  // A tall panel that changes once, after the screen above was photographed.
  "a-changing-panel": () =>
    shell(
      `<h1>Harbor lights</h1><div id="panel"></div>${article(3)}<script>
       let visits=0,below=false; addEventListener("scroll",()=>{ const now=scrollY>innerHeight*1.2; if(now&&!below&&++visits===2) panel.className="next"; below=now; });</script>`,
      `#panel{height:2600px;background:repeating-linear-gradient(45deg,#024 0 9px,#8ac 9px 18px)}
       #panel.next::after{content:"";position:absolute;top:162vh;left:0;right:0;height:900px;background:#a30}`,
    ),
  "a-center-cookies": () =>
    shell(
      `${article(16)}<div id="box"><h2>We value your privacy</h2><p>Accept cookies?</p></div>`,
      `#box{position:fixed;width:420px;height:260px;left:calc(50% - 210px);top:calc(50% - 130px);background:#fff;border:1px solid #000;box-sizing:border-box}`,
    ),
  "a-chat-newsletter": () =>
    shell(
      `${article(20)}<div id="chat"></div><div id="news" hidden>${plain(10)}</div><script>
       addEventListener("scroll",()=>{ if(scrollY>700) news.hidden=false; });</script>`,
      `#chat{position:fixed;right:20px;bottom:20px;width:60px;height:60px;border-radius:50%;background:#06f} #news{position:fixed;left:0;bottom:0;width:320px;height:200px;background:#ffc}`,
    ),
  // --- text effects
  "a-blur-teaser": () =>
    shell(
      `${rows(4, (i) => `<p>${plain(60, i)}</p>`)}<div id="teaser">${rows(8, (i) => `<p>${plain(60, i)}</p>`)}</div>`,
      `#teaser{filter:blur(5px);user-select:none}`,
    ),
  "a-inline-block": () =>
    shell(
      `<p id="one">The boat sails <a style="display:inline-block" href="#">10 km</a> away today.</p>
       <h1 id="two">${"Harbor lights go dark"
         .split(" ")
         .map((w) => `<span style="display:inline-block">${w}</span>`)
         .join(" ")}</h1>
       <h1 id="three">${[..."Harbor"].map((w) => `<span style="display:inline-block">${w}</span>`).join("")}</h1>
       <p id="four" style="text-transform:capitalize">jean-luc o'neil <b>h</b>arbor rock/pier (quiet) 3rd</p>
       <p id="five" lang="tr" style="text-transform:uppercase">istanbul iki</p>
       <p id="six" style="width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">nobody near pier extraordinarily quiet</p>
       ${article(3)}`,
    ),
  // --- addresses that change while scrolling
  "a-scrollspy": () =>
    shell(
      `${rows(8, (i) => `<section id="s${i}"><h2>${plain(3, i)}</h2>${article(3)}</section>`)}<script>
       addEventListener("scroll",()=>{ const s=[...document.querySelectorAll("section")].filter(e=>e.getBoundingClientRect().top<200).at(-1);
         if(s && location.hash!=="#"+s.id) history.replaceState(null,"","#"+s.id); });</script>`,
    ),
  "a-spa-nav": () =>
    shell(
      `${article(24)}<script>addEventListener("go-now",()=>{ history.pushState(null,"","/other"); document.body.innerHTML="<p>Another page entirely</p>"; });</script>`,
    ),
  // --- motion
  "a-js-ticker": () =>
    shell(
      `<div id="tick"><div id="run">${plain(40)}</div></div>${article(16)}<script>
       let x=0;(function f(){ x=(x+1.2)%800; run.style.transform="translateX("+(-x)+"px)"; requestAnimationFrame(f)})();</script>`,
      `#tick{overflow:hidden;white-space:nowrap;background:#eee} #run{display:inline-block}`,
    ),
  "a-marquee": () => shell(`<marquee>${plain(40)}</marquee>${article(16)}`),
  "a-finite-animation": () =>
    shell(
      `<div id="bar"></div>${article(6)}`,
      `#bar{height:20px;width:10px;background:#c00;animation:grow 9s linear 1s both} @keyframes grow{to{width:600px}}`,
    ),
  "a-reveal": () =>
    shell(
      `${rows(24, (i) => `<div class="r">${paragraph(LATIN, 60, i)}</div>`)}<script>
       const io=new IntersectionObserver(es=>es.forEach(({target:t,isIntersecting:v})=>{ clearInterval(t.t); let o=0; if(!v){t.style.opacity=0;return}
         t.t=setInterval(()=>{ o+=.04; t.style.opacity=Math.min(1,o); if(o>=1) clearInterval(t.t)},24); }));
       document.querySelectorAll(".r").forEach(e=>io.observe(e));</script>`,
      `.r{opacity:0}`,
    ),
  // --- lists that take rows away
  "a-virtual": () =>
    shell(
      `<h1>${span("Feed")}</h1><div id="list" style="position:relative;height:9000px"></div><p id="end">${span("End")}</p><script>
       const draw=()=>{ const a=Math.max(0,Math.floor((scrollY-300)/60)), b=Math.min(150,a+24); 
         for(const e of [...list.children]) if(+e.dataset.i<a||+e.dataset.i>=b) e.remove();
         for(let i=a;i<b;i++) if(!list.querySelector('[data-i="'+i+'"]')){ const d=document.createElement("div"); d.dataset.i=i; d.style.cssText="position:absolute;top:"+i*60+"px"; d.textContent="row"+i+" harbor lights went out number "+i;
           const next=[...list.children].find(e=>+e.dataset.i>i); list.insertBefore(d,next??null);} };
       addEventListener("scroll",draw);draw();</script>`,
    ),
  // The same rows are used again with new text, as React does with slot keys.
  "a-recycled": () =>
    shell(
      `<h1>${span("Feed")}</h1><div id="list" style="position:relative;height:9000px">${rows(24, () => `<div style="position:absolute"> </div>`)}</div><script>
       const draw=()=>{ const a=Math.max(0,Math.floor((scrollY-300)/60)); [...list.children].forEach((e,k)=>{ const i=a+k; e.style.top=i*60+"px"; e.firstChild.nodeValue="row"+i+" harbor lights went out number "+i; }); };
       addEventListener("scroll",draw);draw();</script>`,
    ),
  // --- headers
  "a-shrinking-header": () =>
    shell(
      `<header id="h">${spans("Daily Gazette")}</header>${article(22)}<script>
       let last=0; addEventListener("scroll",()=>{ h.classList.toggle("stuck",scrollY>120); h.classList.toggle("away",scrollY>last&&scrollY>120); last=scrollY; });</script>`,
      `header{height:120px;background:#ddd} .stuck{position:fixed;top:0;left:0;right:0;height:50px;transition:transform .3s} .away{transform:translateY(-100%)}`,
    ),
  // --- app shells
  "a-body-scroller": () =>
    shell(article(24), `html,body{height:100%;margin:0;overflow-x:hidden}`),
  "a-iframe-app": () =>
    shell(
      `<iframe src="/zoom" style="border:0;width:100%;height:100vh"></iframe>`,
      `body{padding:0;max-width:none}`,
    ),
  // --- tables: one word to a cell, so nothing has a neighbor
  "a-table": () =>
    shell(
      `<table>${rows(80, (i) => `<tr>${[0, 1, 2, 3].map((j) => `<td>${span(LATIN[(i * 3 + j) % LATIN.length]!)}</td>`).join("")}</tr>`)}</table>`,
      `td{border:1px solid #ccc;padding:4px 0;width:150px;text-align:center}`,
    ),
  "a-same-rows": () =>
    shell(
      `<table>${rows(200, (i) => `<tr><td>Pier nine berth</td><td>status open</td><td>${1000 + i}</td></tr>`)}</table>`,
      `body{max-width:none} td{border-bottom:1px solid #ccc;padding:4px 0;width:300px}`,
    ),
  "a-gallery": () =>
    shell(
      rows(
        12,
        (i) =>
          `<figure style="margin:0 0 30px"><div style="height:380px;background:hsl(${i * 47} 60% 60%)"></div><figcaption>${span(LATIN[i]!)}</figcaption></figure>`,
      ),
    ),
  "a-shadow": () =>
    shell(
      `<x-card></x-card>${article(8)}<script>customElements.define("x-card",class extends HTMLElement{connectedCallback(){const r=this.attachShadow({mode:"closed"});r.innerHTML="<p>"+${JSON.stringify(plain(40))}+"</p>"}})</script>`,
    ),
  "a-busy-thread": () =>
    shell(
      `${article(20)}<script>setInterval(()=>{const e=performance.now()+450;while(performance.now()<e);},500)</script>`,
    ),
  "a-wide": () =>
    shell(
      `<div style="width:2400px">${article(12)}</div>`,
      `body{max-width:none}`,
    ),
  "a-csp": () =>
    shell(
      `<header id="h">${span("Masthead")}</header>${article(14)}<script src="/csp.js"></script>`,
    ),
  "a-later-dialog": () =>
    shell(
      `${article(24)}<dialog id="box"><h2>Sign in to keep reading</h2><p>Members only.</p></dialog><script>
       let visits=0,below=false; addEventListener("scroll",()=>{ const now=scrollY>1500; if(now&&!below&&++visits===2) box.showModal(); below=now; });</script>`,
      `dialog{width:360px;height:220px}`,
    ),
  "a-later-signin": () =>
    shell(
      `${article(24)}<div id="shade" hidden><div id="box"><h2>Sign in to keep reading</h2><p>Members only.</p></div></div><script>
       let visits=0,below=false; addEventListener("scroll",()=>{ const now=scrollY>1500; if(now&&!below&&++visits===2) shade.hidden=false; below=now; });</script>`,
      `#shade{position:fixed;inset:0;background:rgba(0,0,0,.5)} #shade[hidden]{display:none} #box{position:absolute;left:calc(50% - 190px);top:30%;width:380px;background:#fff;padding:24px;box-sizing:border-box}`,
    ),
  // The color of each price says which price the picture shows.
  "a-prices": () =>
    shell(
      `<table>${rows(24, (i) => `<tr><td>${LATIN[i % 20]}</td><td class="p">v0</td><td class="p">v0</td></tr>`)}</table>${rows(3, (i) => `<p>${plain(60, i)}</p>`)}<script>
       let n=0; const colors=["255,200,200","200,255,200","200,200,255","255,255,140"];
       setInterval(()=>{ n++; document.querySelectorAll(".p").forEach((c)=>{ c.firstChild.nodeValue="v"+n%4; c.style.background="rgb("+colors[n%4]+")"; }); },700);</script>`,
      `td{padding:0 30px;font-variant-numeric:tabular-nums}`,
    ),
  "a-stacked-slides": () =>
    shell(
      `<div id="slides">${rows(7, (i) => `<div class="s"><h2>${plain(4, i)}</h2><p>${plain(45, i)}</p></div>`)}</div>${article(16)}`,
      `#slides{position:relative;height:480px;margin-bottom:24px} .s{position:absolute;inset:0;background:#fff;border:1px solid #ccc}`,
    ),
  "a-infinite": () =>
    shell(
      `<div id="feed">${rows(8, (i) => `<p>${plain(60, i)}</p>`)}</div><script>
       let n=8; addEventListener("scroll",()=>{ if(innerHeight+scrollY>document.documentElement.scrollHeight-600 && n<200) setTimeout(()=>{ for(let k=0;k<4;k++,n++){ const p=document.createElement("p"); p.textContent="item"+n+" "+${JSON.stringify("PLAIN")}.replace("PLAIN","harbor lights went out and nobody near pier nine spoke for one whole minute"); feed.append(p);} },150); });</script>`,
    ),
  "a-gif": () =>
    shell(
      `${article(3)}<img width="600" height="500" src="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="500"><rect width="600" height="500" fill="#fff"/><rect width="300" height="500" fill="#c00"><animate attributeName="x" values="0;300;0" dur="1.1s" repeatCount="indefinite"/></rect></svg>')}">${article(9)}`,
    ),
  "a-dropcap": () =>
    shell(
      `<p><span style="float:left;font-size:60px;line-height:1">T</span>he harbor went dark.</p><ol><li>First rule</li><li>Second rule</li></ol>
       <p>Open <button>Settings</button> then <span style="display:inline-flex">Save</span> now.</p>${article(3)}`,
    ),
  "a-css-zoom": () => shell(article(16), `body{zoom:1.25}`),
  "a-ticker-short": () =>
    shell(
      `<h1>${plain(5)}</h1><p>${plain(40)}</p><div id="tick"><div id="run">${plain(40)}</div></div><div style="height:900px;background:#def"></div>${article(3)}<script>
       let x=0;(function f(){ x=(x+1.2)%800; run.style.transform="translateX("+(-x)+"px)"; requestAnimationFrame(f)})();</script>`,
      `#tick{overflow:hidden;white-space:nowrap;background:#eee} #run{display:inline-block}`,
    ),
  "a-search-bar": () =>
    shell(
      `<div id="top"><input id="q" value="harbor"></div>${article(14)}`,
      `#top{position:fixed;top:0;left:0;right:0;height:44px;background:#eee}`,
    ),
  "a-strike-one": () =>
    shell(
      `${rows(3, (i) => `<p>${plain(60, i)}</p>`)}<p><del>${plain(90)}</del></p>${rows(12, (i) => `<p>${plain(60, i)}</p>`)}`,
    ),
  "a-corner-signin": () =>
    shell(
      `${article(24)}<div id="box"><h2>Sign in to keep reading</h2><p>Members only.</p></div>`,
      `#box{position:fixed;left:0;right:0;bottom:0;height:42%;background:#fff;border-top:3px solid #000}`,
    ),
} satisfies Record<string, () => string>);

export type PageServer = {
  url: (name: string) => string;
  /** What the extension sent, by path. */
  sent: {
    path: string;
    body: unknown;
    offlineSave?: { accountId: string; savedAt: string };
  }[];
  origin: string;
  answer: {
    savedPage: number;
    unavailable: boolean;
    captureUnavailable: boolean;
    alternateProject: boolean;
    /** What a waiting PDF gets: 504 is VERA saying its website was too slow. */
    pdf: 201 | 504;
    /** How long VERA takes to say who is connected. */
    connectionMs: number;
  };
  close: () => Promise<void>;
};

export async function servePages(): Promise<PageServer> {
  const sent: PageServer["sent"] = [];
  const answer: PageServer["answer"] = {
    savedPage: 201,
    unavailable: false,
    captureUnavailable: false,
    alternateProject: false,
    pdf: 201,
    connectionMs: 0,
  };
  const project = "11111111-1111-4111-8111-111111111111";
  const alternate = "55555555-5555-4555-8555-555555555555";
  let alternateCapture: string | undefined;
  const later: ServerResponse[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const path = url.pathname.replace("/extension/v1/", "");
        const { offlineSave, ...body } = JSON.parse(
          Buffer.concat(chunks).toString(),
        );
        sent.push({ path, body, ...(offlineSave && { offlineSave }) });
        const reply = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        if (
          answer.unavailable ||
          (answer.captureUnavailable && path.endsWith("/captures"))
        )
          reply(503, {});
        else if (path === "projects")
          reply(200, [
            { id: project, name: "Harbor Lights" },
            ...(answer.alternateProject
              ? [{ id: alternate, name: "Other Project" }]
              : []),
          ]);
        else if (path === "connection-info")
          setTimeout(
            () =>
              reply(200, {
                accountId:
                  request.headers["x-vera-capture-key"] === "b".repeat(64)
                    ? "88888888-8888-4888-8888-888888888888"
                    : "44444444-4444-4444-8444-444444444444",
                account: "Synthetic account",
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
            answer.connectionMs,
          );
        else if (path === `projects/${project}/pdf`)
          reply(
            answer.pdf,
            answer.pdf === 504
              ? {
                  error: {
                    code: "pdf_request_failed",
                    message: "The PDF download timed out.",
                    retryable: true,
                  },
                }
              : {
                  sourceId: "33333333-3333-4333-8333-333333333333",
                  sourceDisposition: "created",
                },
          );
        else if (path === `projects/${project}/capture-source`)
          reply(200, { sourceId: null, quoteCount: 0 });
        else if (path === `projects/${project}/capture-topics`) reply(200, []);
        else if (
          path.startsWith(`projects/${project}/captures/`) &&
          path.endsWith("/saved-page")
        )
          reply(answer.savedPage, {});
        else if (
          answer.alternateProject &&
          path === `projects/${alternate}/captures`
        ) {
          alternateCapture = body.requestId;
          reply(201, {
            captureId: alternateCapture,
            sourceId: "66666666-6666-4666-8666-666666666666",
            sourceDisposition: "created",
            missingPictures: [],
          });
        } else if (
          answer.alternateProject &&
          alternateCapture &&
          path ===
            `projects/${alternate}/captures/${alternateCapture}/saved-page`
        )
          reply(201, {});
        else if (path === `projects/${project}/captures`)
          reply(201, {
            captureId: body.requestId,
            sourceId: "33333333-3333-4333-8333-333333333333",
            sourceDisposition: "created",
            missingPictures: [],
          });
        else reply(404, {});
      });
      return;
    }
    // Never answered. The connection ends with the server.
    if (url.pathname === "/stuck.svg") return;
    // Answered when the page says so.
    if (url.pathname === "/later.svg") {
      later.push(response);
      return;
    }
    if (url.pathname === "/later-go") {
      for (const picture of later.splice(0)) {
        picture.writeHead(200, { "content-type": "image/svg+xml" });
        picture.end(
          '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><rect width="600" height="300" fill="rgb(30,120,90)"/></svg>',
        );
      }
      response.writeHead(204);
      response.end();
      return;
    }
    if (url.pathname === "/slow.svg") {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "image/svg+xml" });
        response.end(
          '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="700"><rect width="640" height="700" fill="rgb(200,30,90)"/></svg>',
        );
      }, 700);
      return;
    }
    if (url.pathname === "/csp.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(
        'const s=new CSSStyleSheet();s.replaceSync("body{margin:0 auto;max-width:640px;font:17px/1.7 sans-serif}");document.adoptedStyleSheets=[s];const h=document.getElementById("h");h.style.position="sticky";h.style.top="0px";h.style.background="#fff";',
      );
      return;
    }
    const make = pages[url.pathname.slice(1)];
    counter = 0;
    response.writeHead(make ? 200 : 404, {
      "content-type": "text/html; charset=utf-8",
      ...(url.pathname === "/a-csp" && {
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'self'",
      }),
    });
    response.end(make ? make() : "");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    // The page and the VERA server are different sites to Chrome.
    url: (name) => `http://localhost:${port}/${name}`,
    origin: `http://127.0.0.1:${port}`,
    sent,
    answer,
    close: async () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
