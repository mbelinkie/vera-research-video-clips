import { once } from "node:events";
import { createServer, type Server } from "node:http";

/**
 * Synthetic pages. Every word sits on its own background color, so a test can
 * tell from the saved picture alone whether the right word is in each box.
 */
const LEVELS = [90, 145, 200, 255];

export function wordColor(index: number): [number, number, number] {
  // Neighbors differ, and so do words one line or one screen apart.
  const mixed = (index * 37 + Math.floor(index / 64) * 11) % 64;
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
      `<p id="mixed">Call <b>Noor</b> نور الدين at pier 9 غدا مساء before noon.</p>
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
  // The same box, but only once the reader is further down, and page unlocked.
  "late-paywall": () =>
    shell(
      `${article(24)}<div id="box" hidden>${span("Subscribe")}</div>
       <script>
       let visits = 0, below = false;
       addEventListener("scroll", () => {
         const now = scrollY > 1500;
         if (now && !below && ++visits === 2) box.hidden = false;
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

export type PageServer = {
  url: (name: string) => string;
  /** What the extension sent, by path. */
  sent: { path: string; body: unknown }[];
  origin: string;
  answer: { savedPage: number };
  close: () => Promise<void>;
};

export async function servePages(): Promise<PageServer> {
  const sent: PageServer["sent"] = [];
  const answer = { savedPage: 201 };
  const project = "11111111-1111-4111-8111-111111111111";
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const path = url.pathname.replace("/extension/v1/", "");
        sent.push({ path, body: JSON.parse(Buffer.concat(chunks).toString()) });
        const reply = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        if (path === "projects")
          reply(200, [{ id: project, name: "Harbor Lights" }]);
        else if (path.endsWith("/saved-page")) reply(answer.savedPage, {});
        else
          reply(201, {
            captureId: "22222222-2222-4222-8222-222222222222",
            sourceId: "33333333-3333-4333-8333-333333333333",
            sourceDisposition: "created",
            missingPictures: [],
          });
      });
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
    const make = pages[url.pathname.slice(1)];
    counter = 0;
    response.writeHead(make ? 200 : 404, {
      "content-type": "text/html; charset=utf-8",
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
