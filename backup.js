// 録音と結果を、自分の GitHub の非公開リポジトリに送る・取り込む（shell.js の call・toWav などを使う）。
// 送るものの選び方と置き場所は、PC の tonematch backup と同じ。どちらからも同じリポジトリを使える。
const BK = "tonematch.backup";          // { repo, key, last, include }
const API = "https://api.github.com";
const TEXT = /\.(json|csv|html|md|txt|ya?ml)$/i;
const PER_COMMIT = 30, TEXT_PER_COMMIT = 4e6;     // 途中で切れても、送った分が残るように分ける
const mb = n => n < 1e5 ? "0.1MB 未満" : (n / 1e6).toFixed(1) + "MB";
const saved = () => { try { return JSON.parse(localStorage.getItem(BK)) || {}; } catch { return {}; } };
const save = x => localStorage.setItem(BK, JSON.stringify({ ...saved(), ...x }));

class BackupError extends Error {}
const pause = ms => new Promise(ok => setTimeout(ok, ms));

async function gh(path, { method = "GET", body, raw = false, missing } = {}) {
  const { key, repo } = saved();
  for (let round = 0; ; round++) {
    let r;
    try {
      r = await fetch(`${API}/repos/${repo}${path}`, {
        method, cache: "no-store", body: body && JSON.stringify(body),
        headers: { Authorization: "Bearer " + key, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      });
    } catch { throw new BackupError("GitHub につながりませんでした。電波を確かめて、もう一度押してください"); }
    if (r.ok) return raw ? r.arrayBuffer() : r.json();
    const message = (await r.json().catch(() => ({}))).message || "", wait = +r.headers.get("Retry-After");
    if ((r.status === 429 || r.status === 403) && (wait || /rate limit/i.test(message)) && round < 3 && wait <= 120) {
      bkSay(`GitHub が混み合っているので、${wait || 60} 秒待っています…`);
      await pause((wait || 60) * 1000);
      continue;
    }
    if (r.status >= 500 && round < 3 && method === "GET") { await pause(1500 * (round + 1)); continue; }
    if (missing && missing.includes(r.status)) return null;
    const e = new BackupError(
      r.status === 401 ? "キーが正しくないか、期限が切れています。新しいキーを作って、つなぎ直してください" :
      r.status === 403 && !/rate limit/i.test(message) ? "このキーでは書き込めません。キーを作るときに、Contents を「Read and write」にしてください" :
      r.status === 404 ? `「${repo}」が見つかりません。名前と、キーで選んだリポジトリを確かめてください` :
      `GitHub に断られました（${r.status} ${message}）`);
    e.status = r.status;
    throw e;
  }
}

// 送り先の今の中身。録音を公開してしまわないように、毎回、非公開かを確かめる
async function remote() {
  const info = await gh("");
  if (info.private !== true) throw new BackupError("このリポジトリは公開されています。録音は送らずに止めました。GitHub で非公開にするか、別のリポジトリにしてください");
  const branch = info.default_branch;
  const ref = await gh(`/git/ref/heads/${branch}`, { missing: [404, 409] });     // まだ空なら 409
  if (!ref) return { branch, head: null, files: new Map() };
  const head = ref.object.sha, tree = (await gh(`/git/commits/${head}`)).tree.sha;
  const list = await gh(`/git/trees/${tree}?recursive=1`);
  return { branch, head, tree, partial: list.truncated, files: new Map(list.tree.filter(x => x.type === "blob").map(x => [x.path, x])) };
}

function base64(buf) {
  return new Promise((ok, ng) => {
    const r = new FileReader();
    r.onload = () => ok(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => ng(r.error);
    r.readAsDataURL(new Blob([buf]));
  });
}

async function commit(at, entries, message) {
  const tree = await gh("/git/trees", { method: "POST", body: { base_tree: at.tree, tree: entries } });
  const c = await gh("/git/commits", { method: "POST", body: { message, tree: tree.sha, parents: [at.head] } });
  await gh(`/git/refs/heads/${at.branch}`, { method: "PATCH", body: { sha: c.sha, force: false } });
  at.head = c.sha; at.tree = tree.sha;
}

async function backup() {
  bkSay("送り先を確かめています…");
  let at = await remote();
  bkSay("送るものを調べています…");
  const local = JSON.parse(await call("files", { include: saved().include || [] }));
  if (!at.head) {
    const readme = local.files.find(f => f.path === "README.md");
    await gh("/contents/README.md", { method: "PUT", body: { message: "バックアップを始める", content: await base64(new TextEncoder().encode(readme.text)) } });
    for (let i = 0; !at.head; i++) {
      if (i === 5) throw new BackupError("送り先の準備が終わりませんでした。少し待って、もう一度押してください");
      if (i) await pause(1000);
      at = await remote();
    }
  }
  // m4a などは、取り込んだときに中身を WAV に替えている。元のファイルを上書きしないように、あるものは送らない
  const todo = local.files.filter(f => at.files.get(f.path)?.sha !== f.sha && !(NEEDS_DECODE.test(f.path) && at.files.has(f.path)));
  const total = todo.reduce((n, f) => n + f.size, 0), refused = [...local.too_large], stamp = new Date().toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" });
  let entries = [], text = 0, done = 0, sent = 0;
  const flush = async () => {
    if (!entries.length) return;
    const message = `iPhone からのバックアップ ${stamp}（${entries.length} ファイル）`;
    try { await commit(at, entries, message); }
    catch (e) {
      if (e.status !== 422 && e.status !== 409) throw e;
      at = await remote();                    // 同じときに PC から送られていたら、その続きに足す
      await commit(at, entries, message);
    }
    sent += entries.length; entries = []; text = 0;
  };
  for (const f of todo) {
    bkSay(`送っています（${sent + entries.length + 1} / ${todo.length}、${mb(total)}）`, done / total);
    const item = { path: f.path, mode: "100644", type: "blob" };
    const data = f.text ?? await call("read", { path: f.path });
    if (typeof data === "string") item.content = data;
    else if (TEXT.test(f.path) && data.byteLength < 1e6) item.content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(data);
    else {
      try { item.sha = (await gh("/git/blobs", { method: "POST", body: { content: await base64(data), encoding: "base64" } })).sha; }
      catch (e) {
        if (e.status !== 413 && !(e.status === 422 && f.size > 2e7)) throw e;
        refused.push(f.path.split("/").pop()); done += f.size; continue;
      }
    }
    entries.push(item); done += f.size;
    if (item.content) text += f.size;
    if (entries.length >= PER_COMMIT || text > TEXT_PER_COMMIT) await flush();
  }
  await flush();
  save({ last: Date.now() });
  showLeft(local.left_out);
  return (sent ? `バックアップしました（${sent} ファイル）。` : "新しく送るものはありませんでした。") +
    (refused.length ? `大きすぎて送れなかったもの: ${refused.join("、")}` : "");
}

// ---- 取り込む ----
let found = [];
const isAudio = f => !/^output\//.test(f.path) && /\.(wav|mp3|flac|ogg|aiff?|m4a|aac|mp4|mov|caf|wma|opus|webm)$/i.test(f.path);
const size = list => list.reduce((n, f) => n + f.size, 0);
async function look() {
  bkSay("バックアップの中身を調べています…");
  const at = await remote(), local = JSON.parse(await call("files", { include: [] })), here = new Set(local.here);
  found = [...at.files.values()].filter(f => local.folders.includes(f.path.split("/")[0]) && !here.has(f.path));
  const audio = found.filter(isAudio), rest = found.filter(f => !isAudio(f));
  $("bkFound").hidden = !found.length;
  $("bkFoundMsg").textContent = `結果と測定: ${rest.length} ファイル（${mb(size(rest))}）`;
  $("bkAudio").checked = size(audio) < 1.5e8; $("bkAudio").parentElement.hidden = !audio.length;
  $("bkAudioMsg").textContent = `録音も取り込む: ${audio.length} ファイル（${mb(size(audio))}）` + (size(audio) >= 1.5e8 ? "。多いので、iPhone のメモリが足りなくなるおそれがあります" : "");
  return (found.length ? "この iPhone にないものがありました。" : "この iPhone にないものは、ありませんでした。") + (at.partial ? "（ファイルが多すぎて、一部しか調べられませんでした）" : "");
}
async function restore() {
  const list = found.filter(f => $("bkAudio").checked || !isAudio(f)), total = size(list), failed = [];
  let done = 0, n = 0;
  await remote();                                 // キーとつなぎ先が変わっていないか
  for (const f of list) {
    bkSay(`取り込んでいます（${n + failed.length + 1} / ${list.length}、${mb(total)}）`, done / total);
    let body = await gh(`/git/blobs/${f.sha}`, { raw: true });
    done += f.size;
    // Python は m4a などを読めないので、名前はそのままで中身を WAV にする（名前を変えると、前の結果から聴けなくなる）
    if (NEEDS_DECODE.test(f.path)) {
      try { body = await (await toWav(new File([body], f.path.split("/").pop()))).arrayBuffer(); }
      catch { failed.push(f.path.split("/").pop()); continue; }
    }
    await call("write", { path: f.path, body }, [body]);
    if (++n % 20 === 0) await call("keep", {});
  }
  await call("keep", {});
  found = []; $("bkFound").hidden = true;
  return `取り込みました（${n} ファイル）。` + (failed.length ? `読めなかったもの: ${failed.join("、")}` : "");
}

// ---- 画面 ----
function bkSay(text, at, bad) {
  $("bkMsg").hidden = !text; $("bkMsg").textContent = text || ""; $("bkMsg").className = bad ? "err" : "";
  $("bkBar").hidden = at === undefined; $("bkBar").firstElementChild.style.width = (at || 0) * 100 + "%";
}
function showLeft(list) {
  const include = new Set(saved().include || []);
  $("bkLeft").hidden = !list.length;
  $("bkLeftList").replaceChildren(...list.map(x => {
    const l = document.createElement("label"), i = document.createElement("input"), t = document.createElement("span");
    l.className = "check"; i.type = "checkbox"; i.checked = include.has(x.name);
    i.onchange = () => { const s = new Set(saved().include || []); i.checked ? s.add(x.name) : s.delete(x.name); save({ include: [...s] }); };
    t.textContent = `${x.name}（${x.why}、${mb(x.size)}）`;
    l.append(i, t);
    return l;
  }));
}
function bkShow() {
  const s = saved();
  $("bkSetup").hidden = !!s.key; $("bkMain").hidden = !s.key;
  $("bkTo").textContent = s.repo || "";
  $("bkLast").textContent = s.last ? "前回のバックアップ: " + new Date(s.last).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" }) : "まだバックアップしていません";
  if (!$("bkRepo").value) $("bkRepo").value = s.repo || (/\.github\.io$/.test(location.hostname) ? location.hostname.split(".")[0] + "/guiter_app-backup" : "");
}
let changed = false;
async function bkRun(f) {
  const buttons = [...$("backup").querySelectorAll("button")];
  let wake = null;
  buttons.forEach(b => { b.disabled = true; });
  try { wake = await navigator.wakeLock.request("screen"); } catch { /* なくても動く */ }
  try { const t = await f(); bkSay(t); }
  catch (e) { bkSay(e instanceof BackupError ? e.message : "うまくいきませんでした: " + e.message, undefined, true); }
  if (wake) wake.release().catch(() => {});
  buttons.forEach(b => { b.disabled = false; });
  bkShow();
}
function openBackup() {
  if (job) return;
  bkSay(""); bkShow(); $("bkFound").hidden = $("bkLeft").hidden = true;
  $("app").hidden = true; $("backup").hidden = false;
  if (saved().key) call("files", { include: [] }).then(t => showLeft(JSON.parse(t).left_out)).catch(() => {});
}
$("bkClose").onclick = () => {
  $("backup").hidden = true; $("app").hidden = false;
  if (changed) { changed = false; $("app").contentWindow.location.reload(); }     // 取り込んだものを一覧に出す
};
$("bkSetup").onsubmit = e => {
  e.preventDefault();
  bkRun(async () => {
    save({ repo: $("bkRepo").value.trim(), key: $("bkKey").value.trim() });
    try { bkSay("確かめています…"); await remote(); }
    catch (err) { save({ key: "" }); throw err; }
    $("bkKey").value = "";
    return "つながりました。「いまバックアップする」を押すと送ります。";
  });
};
$("bkSend").onclick = () => bkRun(backup);
$("bkLook").onclick = () => bkRun(look);
$("bkFetch").onclick = () => { changed = true; bkRun(restore); };
$("bkForget").onclick = () => { save({ key: "" }); bkSay("この iPhone からキーを消しました。GitHub の側のキーは、GitHub の設定から消せます。"); bkShow(); };
