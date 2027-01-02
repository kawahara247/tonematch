// 外側の画面。Python・分離・中の画面（iframe）をつなぐ。
const $ = id => document.getElementById(id);
const APP = new URL("app/", location.href).pathname, PREFIX = APP.slice(0, -1);
const CRASH_KEY = "tonematch.separating";
const NEEDS_DECODE = /\.(m4a|aac|mp4|mov|caf|wma|opus|webm)$/i;   // Python の側で読めない形式

// ---- Python ----
let py = null, seq = 0, ready = null, resume = null, drained = null;
let active = false;                   // この画面がアプリを動かしているか（同時に動かすのは 1 つだけ。useAlone）
const waiting = new Map();
function boot(quiet) {
  if (!active) return ready;          // ほかの画面に譲ったあとは、動かさない
  py = new Worker("py-worker.js", { type: "module" });
  const mine = py;
  ready = new Promise((ok, ng) => {
    py.onerror = e => ng(new Error(e.message || "Python を始められませんでした"));
    py.onmessage = ({ data: d }) => {
      if (mine !== py) return;
      if (d.type === "step" && !quiet) { $("bootMsg").textContent = d.text + "…"; $("bootBar").firstElementChild.style.width = d.at * 100 + "%"; }
      else if (d.type === "ready") ok();
      else if (d.type === "failed") ng(new Error(d.message));
      else if (d.type === "result") {
        const w = waiting.get(d.id); waiting.delete(d.id);
        if (w) d.error ? w[1](new Error(d.error)) : w[0](d.result);
        if (!waiting.size) drained?.();
      }
    };
  });
  ready.catch(() => {});
  if (resume) { resume(ready); resume = null; }
  return ready;
}
async function call(name, args = {}, transfer = []) {
  for (let r; r !== ready;) { r = ready; await r; }     // 待っている間に Python が止まったら、次に始まるまで待つ
  return new Promise((ok, ng) => { const id0 = ++seq; waiting.set(id0, [ok, ng, name]); py.postMessage({ ...args, call: name, id0 }, transfer); });
}
function stopPython() {
  py.terminate();
  ready = new Promise(ok => { resume = ok; });          // 次の boot まで、新しい呼び出しは待つ
  // Python は 1 つずつ順に動かすので、動きかけていたのは先頭だけ。残りは手つかず（fresh）で、あとでやり直せる
  let fresh = false;
  for (const [, ng] of waiting.values()) { ng(Object.assign(new Error("途中でやめました"), { restarted: true, fresh })); fresh = true; }
  waiting.clear();
  drained?.();
}
// 頼んである仕事が全部終わるまで待つ（録音の保存の途中で Python を止めないため）
async function idle() {
  while (waiting.size) await new Promise(ok => { drained = ok; });
  drained = null;
}
async function http(r) {
  for (;;) {
    try { return await call("http", { ...r, prefix: PREFIX }); }
    catch (e) { if (!e.restarted || (r.method !== "GET" && !e.fresh)) throw e; }   // 読むだけのものと、手つかずのものは、Python が戻ってからやり直す
  }
}
const json = (status, x) => ({ status, headers: [["Content-Type", "application/json"], ["Cache-Control", "no-store"]], body: new TextEncoder().encode(JSON.stringify(x)).buffer });
const parse = r => JSON.parse(new TextDecoder().decode(r.body));

// ---- 音のファイルを WAV にする ----
function wav(chs, sr) {
  const n = chs[0].length, c = chs.length, buf = new ArrayBuffer(44 + n * c * 2), v = new DataView(buf), o = new Int16Array(buf, 44);
  const s = (at, t) => [...t].forEach((x, i) => v.setUint8(at + i, x.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36 + n * c * 2, true); s(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, c, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * c * 2, true); v.setUint16(32, c * 2, true); v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, n * c * 2, true);
  chs.forEach((ch, k) => { for (let i = 0; i < n; i++) o[i * c + k] = Math.max(-1, Math.min(1, ch[i])) * 32767; });
  return buf;
}
async function toWav(f) {
  let data;
  try { data = await f.arrayBuffer(); }
  catch { throw new Error(`「${f.name}」を開けませんでした。iCloud にあるファイルは、「ファイル」アプリで先にダウンロードしてください`); }
  let a;
  try { a = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(data); }
  catch { throw new Error(`「${f.name}」を読めませんでした。Apple Music など、保護された曲は使えません`); }
  const chs = Array.from({ length: Math.min(2, a.numberOfChannels) }, (_, i) => a.getChannelData(i));
  return new File([wav(chs, 44100)], f.name.replace(/\.[^.]+$/, "") + ".wav", { type: "audio/wav" });
}

// ---- 中の画面からの送信 ----
// ファイルの入った送信は、sw.js を通さずにここで直接受け取る。Safari は、sw.js に届いたファイルを読み直せないことがあり
// （「Type error」になる）、日本語の名前のファイルも失うため
async function pack(form) {
  const line = "----tonematch" + crypto.randomUUID(), parts = [], q = t => t.replace(/\r?\n/g, "%0D%0A").replace(/"/g, "%22");
  for (let [name, v] of form) {
    const head = `--${line}\r\nContent-Disposition: form-data; name="${q(name)}"`;
    if (typeof v === "string") { parts.push(`${head}\r\n\r\n${v.replace(/\r?\n/g, "\r\n")}\r\n`); continue; }
    if (NEEDS_DECODE.test(v.name)) v = await toWav(v);
    parts.push(`${head}; filename="${q(v.name)}"\r\nContent-Type: ${v.type || "application/octet-stream"}\r\n\r\n`, await v.arrayBuffer(), "\r\n");
  }
  parts.push(`--${line}--\r\n`);
  return { headers: [["Content-Type", "multipart/form-data; boundary=" + line]], body: await new Blob(parts).arrayBuffer() };
}
function takeOverFetch(w) {
  const original = w.fetch.bind(w);
  w.fetch = async (to, init) => {
    if (!init || init.method !== "POST" || !(init.body instanceof w.FormData)) return original(to, init);
    let r;
    try { r = await respond({ method: "POST", url: new URL(to, w.location.href).href, ...await pack(init.body) }); }
    catch (e) { r = json(400, { error: e.message }); }
    return new w.Response(r.body, { status: r.status, headers: r.headers });
  };
}
$("app").addEventListener("load", () => takeOverFetch($("app").contentWindow));

// ---- 解析 ----
let job = null, stopSep = null;       // 動いている解析 { id, status, … }
const jobs = new Map();
function work(text, at) { $("work").hidden = !text; $("workMsg").textContent = text || ""; $("workBar").style.width = (at || 0) * 100 + "%"; }

function separate({ left, right }, round) {
  return new Promise((ok, ng) => {
    const w = new Worker("sep-worker.js", { type: "module" }), what = round === 1 ? "お手本からギターを分離しています" : "分離で削られる量を測っています";
    const end = f => x => { w.terminate(); stopSep = null; try { localStorage.removeItem(CRASH_KEY); } catch { /* */ } f(x); };
    stopSep = () => end(ng)(new Error("やめました"));
    try { localStorage.setItem(CRASH_KEY, String(Math.round(left.length / 44100))); } catch { /* 落ちたことを覚えられないだけ */ }
    w.onerror = e => end(ng)(new Error(e.message || "分離の部品を読み込めませんでした"));
    w.onmessage = ({ data: d }) => {
      if (d.type === "load") work(`分離モデルを読み込んでいます（${Math.round(d.got / 1e6)} / ${Math.round(d.total / 1e6)}MB、最初の 1 回だけ）`, d.got / d.total);
      else if (d.type === "init") work(`${what}（準備中）`, 0);
      else if (d.type === "run") {
        const left = d.chunk > 1 ? Math.ceil(d.seconds / (d.chunk - 1) * (d.chunks - d.chunk + 1)) : 0;
        work(`${what}（${d.chunk} / ${d.chunks}${left ? `、あと約 ${left} 秒` : ""}）`, (d.chunk - 1) / d.chunks);
      } else if (d.type === "done") end(ok)(d.stems);
      else end(ng)(new Error("分離できませんでした: " + d.message));
    };
    w.postMessage({ left, right }, [left.buffer, right.buffer]);
  });
}

async function runJob(j, req) {
  let wake = null, innerId = j.id;
  const stopped = new Promise((_, ng) => { j.stop = () => ng(new Error("やめました")); });
  stopped.catch(() => {});
  const step = p => Promise.race([p, stopped]);          // 「やめる」を押したら、何を待っていてもすぐ終わりにする
  try {
    try { wake = await navigator.wakeLock.request("screen"); } catch { /* なくても動く */ }
    for (let round = 1; ; round++) {
      work("解析しています…", 1);
      const { need } = await step(call("job", { id: innerId }));
      if (!need) break;
      if (round > 4) throw new Error("分離が終わらないので、やめました");
      // 分離は約 1.1GB 使う。Python と同時に置くと Safari に落とされかねないので、いったん片付ける
      await step(idle());
      stopPython();
      let stems;
      const key = need.key;
      try { stems = await separate(need, round); }
      finally { work("解析の続きを準備しています…", 1); boot(true); }
      if (j.cancelled) throw new Error("やめました");
      await step(call("stems", { key, stems }, stems.map(s => s.buffer)));
      const r = await step(http({ ...req, body: req.body.slice(0) }));
      if (r.status !== 202) throw new Error(parse(r).error || `続きを始められませんでした（${r.status}）`);
      innerId = parse(r).job;
    }
    const r = await step(http({ method: "GET", url: `${location.origin}${APP}jobs/${innerId}`, headers: [], body: null }));
    j.done = r.status === 200 ? parse(r) : { status: "error", error: "結果が見つかりませんでした" };
  } catch (e) {
    j.done = { status: "error", error: e.message };
  }
  if (wake) wake.release().catch(() => {});
  job = null; work(null);
}
$("cancel").onclick = () => {
  if (!job) return;
  job.cancelled = true;
  if (stopSep) { stopSep(); return; }
  job.stop();
  // 解析の計算中なら Python ごと止める。立ち上げ直している間や、録音の保存中なら、止めなくてよい
  const [running] = waiting.values();
  if (running?.[2] === "job") { stopPython(); boot(true); }
};

// ---- 中の画面からのアクセス（sw.js から届く）----
async function respond(req) {
  const path = new URL(req.url).pathname;
  const m = path.match(/\/jobs\/([^/]+)$/);
  if (m) {
    const j = jobs.get(m[1]);
    return j ? json(200, j.done || { status: "running" }) : json(404, { error: "解析の途中でページが閉じました。もう一度押してください" });
  }
  const starts = req.method === "POST" && /^(compare|suggest|notes|tabs|tabs\/[^/]+\/check)$/.test(path.startsWith(APP) ? path.slice(APP.length) : "");
  if (starts && job) return json(409, { error: "ほかの解析が動いています" });
  const keep = starts ? { ...req, body: req.body.slice(0) } : null;
  const r = await http(req);
  if (starts && r.status === 202) {
    const j = { id: parse(r).job };
    job = j; jobs.set(j.id, j); runJob(j, keep);
  }
  return r;
}
if (navigator.serviceWorker) navigator.serviceWorker.addEventListener("message", async e => {
  if (e.data.type !== "http") return;
  if (!active) { e.ports[0].postMessage(null); return; }   // ほかの画面が答える
  let r;
  try { r = await respond(e.data); }
  catch (err) {
    r = { status: 500, headers: [["Content-Type", "application/json; charset=utf-8"]], body: new TextEncoder().encode(JSON.stringify({ error: "うまくいきませんでした: " + err.message })).buffer };
  }
  e.ports[0].postMessage(r, [r.body]);
});

// ---- 始める ----
function bootFailed(e) {
  $("bootMsg").textContent = "始められませんでした: " + e.message; $("bootMsg").className = "err";
  $("bootBar").hidden = true;
  const b = $("retry"); b.hidden = false; b.textContent = "もう一度読み込む"; b.onclick = () => location.reload();
}
$("retry").onclick = () => location.reload();

function ask(text, label) {
  $("bootMsg").textContent = text;
  $("bootBar").hidden = $("bootSub").hidden = true;
  const b = $("retry"); b.hidden = false; b.textContent = label;
  return new Promise(ok => { b.onclick = () => { $("bootBar").hidden = $("bootSub").hidden = false; b.hidden = true; ok(); }; });
}
// Safari のタブは、7 日使わないと録音ごと消されることがある。ホーム画面のアイコンから開いた分は消されないが、
// 録音の置き場所が Safari のタブとは別になるので、使い始める前に知らせる
async function askHomeScreen() {
  const KEY = "tonematch.tab_ok";
  let seen = false;
  try { seen = !!localStorage.getItem(KEY); } catch { /* */ }
  if (navigator.standalone !== false || seen) return;     // standalone が false なのは、iPhone の Safari のタブだけ
  await ask("先に、共有ボタンから「ホーム画面に追加」をして、できたアイコンから開いてください。Safari のタブのまま使うと、7 日使わなかったときに録音と結果が消えることがあります。タブとアイコンでは、録音の置き場所が別になります。", "このままタブで試す");
  try { localStorage.setItem(KEY, "1"); } catch { /* 次も聞くだけ */ }
}
// 録音の置き場所は、開いている画面みんなで 1 つ。2 つの画面で同時に動かすと、あとから保存した方が、もう片方の録音を消してしまう。
// 先に開いている画面があれば知らせ、こちらで使うなら、先の画面を止めてから始める
async function useAlone() {
  if (!navigator.locks) { active = true; return; }
  const take = options => new Promise((ok, ng) => {
    navigator.locks.request("tonematch", options, lock => {
      if (!lock) { ok(false); return; }
      active = true; ok(true);
      return new Promise(() => {});      // 画面を閉じるまで持っておく
    }).catch(e => active ? handOver() : ng(e));
  });
  for (let i = 0; i < 5; i++) {          // 開き直した直後は、前の画面が片付くまで少しかかる
    if (await take({ ifAvailable: true })) return;
    await new Promise(ok => setTimeout(ok, 200));
  }
  await ask("ほかの画面（タブ）でも ToneMatch を開いています。録音が消えないように、同時に使えるのは 1 つだけです。こちらで使うと、もう 1 つの画面は止まります。録音や解析の途中なら、先に終わらせてください。", "こちらの画面で使う");
  await take({ steal: true });
}
function handOver() {
  active = false;
  job?.stop(); stopSep?.(); py?.terminate();
  work(null); $("app").remove(); $("backup").hidden = true; $("boot").hidden = false;
  $("bootMsg").textContent = "ほかの画面で ToneMatch を使い始めたので、この画面は止めました。この画面は閉じてかまいません。";
  $("bootBar").hidden = $("bootSub").hidden = true;
  const b = $("retry"); b.hidden = false; b.textContent = "この画面に戻す"; b.onclick = () => location.reload();
}
(async () => {
  if (!navigator.serviceWorker) throw new Error("このブラウザでは使えません。iPhone の Safari で開いてください（プライベートブラウズでは使えません）");
  await navigator.serviceWorker.register("sw.js");
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller || !self.crossOriginIsolated) {
    let again = false;
    try { again = !sessionStorage.getItem("tm.reloaded"); sessionStorage.setItem("tm.reloaded", "1"); } catch { /* */ }
    if (again) { location.reload(); return; }
    if (!navigator.serviceWorker.controller) throw new Error("準備が終わりませんでした。もう一度読み込んでください");
  }
  navigator.serviceWorker.startMessages();
  await askHomeScreen();
  await useAlone();
  navigator.storage?.persist?.().catch(() => {});       // iPhone の空きが減っても、録音が消されにくくなる
  await boot(false);
  let crashed = null;
  try { crashed = localStorage.getItem(CRASH_KEY); localStorage.removeItem(CRASH_KEY); } catch { /* */ }
  if (crashed) await ask(`前回、${crashed} 秒の音を分離している途中でページが閉じました。メモリ不足のおそれがあります。区間を短くするか、ほかのアプリを閉じて試してください。`, "続ける");
  $("app").src = "app/";
  $("app").hidden = false; $("boot").hidden = true;
})().catch(bootFailed);
