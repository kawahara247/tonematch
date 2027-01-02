// 1. app/ の下へのアクセスを、画面の中で動いている Python（shell.js 経由）に渡す
// 2. 部品を iPhone に残し、2 回目からはネットにつながなくても開けるようにする
// 3. 分離を複数のスレッドで動かすためのヘッダーを付ける（GitHub Pages では付けられない）
const VERSION = "2f85b7006325", HEAVY = "a6e4d3cf24fa";     // build.py が中身から作る
const PAGES = "tonematch-pages-" + VERSION, PARTS = "tonematch-parts-" + HEAVY;
const BASE = new URL("./", self.location.href), APP = new URL("app/", BASE).pathname;

const FILES = ["./", "tonematch.zip", "backup.js", "icon.png", "manifest.webmanifest", "py-worker.js", "sep-worker.js", "shell.js"];       // 画面のファイル。替わったときに全部そろえておき、次につながらなくても開けるようにする

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(PAGES).then(c => c.addAll(FILES.map(f => new Request(f, { cache: "no-cache" })))));
});
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (/^tonematch-(pages|parts)-/.test(k) && k !== PAGES && k !== PARTS) await caches.delete(k);
  await self.clients.claim();
})()));

function isolate(status, statusText, headers, body) {
  const h = new Headers(headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response([101, 204, 205, 304].includes(status) ? null : body, { status, statusText, headers: h });
}

async function fromFiles(req) {
  const path = new URL(req.url).pathname.slice(BASE.pathname.length);
  const heavy = /^(py|ort)\//.test(path), cache = await caches.open(heavy ? PARTS : PAGES);
  let r = await cache.match(req, { ignoreSearch: true });
  if (r && !heavy && navigator.onLine !== false) {
    // 画面のファイルは新しいものを先に見る（つながらない・公開ページがないときは、残してあるものを使う）
    const now = await fetch(req, { cache: "no-cache" }).catch(() => null);
    if (now && now.ok) r = now;
  } else if (!r) r = await fetch(req, heavy ? {} : { cache: "no-cache" });
  if (r.ok && r.status === 200 && r.type !== "opaque") {
    const copy = r.clone();
    try { await cache.put(req, copy); } catch { /* 残せなくても動く */ }
  }
  return isolate(r.status, r.statusText, r.headers, r.body);
}

async function fromPython(req) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const shells = all.filter(c => { const p = new URL(c.url).pathname; return p === BASE.pathname || p === BASE.pathname + "index.html"; });
  const body = ["GET", "HEAD"].includes(req.method) ? null : await req.arrayBuffer();
  // 2 つの画面で開いているときは、アプリを動かしている方だけが答える（ほかは null を返す）
  const ask = shell => new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = e => e.data ? resolve(e.data) : reject();
    shell.postMessage({ type: "http", method: req.method, url: req.url, headers: [...req.headers], body }, [ch.port2]);
  });
  const res = await Promise.any(shells.map(ask)).catch(() => null);
  if (!res) return Response.redirect(BASE.href, 302);
  // 303 などの移動は、ブラウザに任せる
  const to = new Headers(res.headers).get("Location");
  if (to && res.status >= 300 && res.status < 400) return Response.redirect(new URL(to, req.url).href, res.status);
  return isolate(res.status, "", res.headers, res.body);
}

self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (u.origin !== BASE.origin || !u.pathname.startsWith(BASE.pathname)) return;
  e.respondWith(u.pathname.startsWith(APP) ? fromPython(e.request) : fromFiles(e.request));
});
