import { reverb, channelState, envDb } from "./reverb.js?v=2";

const $ = id => document.getElementById(id);
const REC_S = 20, SEP_S = 10, SR = 44100, KEY = "tonematch.trial.v1";
const KINDS = { dry: "リバーブなし", room: "短いリバーブ", hall: "長いリバーブ" };
const LABEL = { none: "なし", short: "短い", medium: "中くらい", long: "長い", unknown: "分からない" };
const CHANNEL = { stereo: "ステレオ（左右が違う）", same: "2 チャンネル、左右が同じ", mono: "モノラル", dead: "片側だけ（もう片側は無音）" };
const PLAY = 1, REST = 1.3;  // 合図: 弾いて伸ばす秒数、止めて待つ秒数
const db = x => 20 * Math.log10(Math.max(x, 1e-6));
const say = (id, t, err = false) => { $(id).textContent = t; $(id).classList.toggle("err", err); };
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };

// 結果だけを残す（音は残さない）。分離の途中でページが落ちたことも、ここから分かる
let R = { takes: {}, sep: null };
try { R = { ...R, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { /* 読めなければ新しく始める */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(R)); } catch { /* 保存できなくても続ける */ } };

// ---- スレッドを使えるようにする（sw.js）。最初の 1 回だけ読み込み直す ----
if ("serviceWorker" in navigator && !self.crossOriginIsolated) {
  navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).then(() => {
    if (sessionStorage.getItem("tm.reloaded")) return;
    sessionStorage.setItem("tm.reloaded", "1");
    location.reload();
  }).catch(() => { /* 使えなければ 1 スレッドで動く */ });
}

// ---- WAV ----
function wav(chs, sr) {
  const n = chs[0].length, c = chs.length, v = new DataView(new ArrayBuffer(44 + n * c * 3));
  const s = (o, t) => [...t].forEach((x, i) => v.setUint8(o + i, x.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36 + n * c * 3, true); s(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, c, true); v.setUint32(24, sr, true); v.setUint32(28, sr * c * 3, true); v.setUint16(32, c * 3, true); v.setUint16(34, 24, true);
  s(36, "data"); v.setUint32(40, n * c * 3, true);
  let o = 44;
  for (let i = 0; i < n; i++) for (const ch of chs) {
    const x = Math.round(Math.max(-1, Math.min(1, ch[i])) * 8388607);
    v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255); o += 3;
  }
  return new Blob([v], { type: "audio/wav" });
}
function player(blob) {
  const a = el("audio"); a.controls = true; a.src = URL.createObjectURL(blob); return a;
}
async function saveFile(blob, name) {
  const f = new File([blob], name, { type: "audio/wav" });
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch { /* やめたとき */ }
    return;
  }
  const a = el("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click();
}

// ---- 録音 ----
const WORKLET = `registerProcessor("tap", class extends AudioWorkletProcessor {
  process(i) { const c = i[0]; if (c && c.length) this.port.postMessage(c.slice(0, 2).map(x => x.slice())); return true; } });`;
let rec = null;
const blobs = {};

async function start() {
  if (!navigator.mediaDevices || !window.AudioWorkletNode) return say("recMsg", "このブラウザでは録音できません。Safari で https:// のアドレスを開いてください。", true);
  $("rec").disabled = true;
  let stream = null, ctx = null;
  try {
    const open = id => navigator.mediaDevices.getUserMedia({ audio: { ...(id ? { deviceId: { exact: id } } : {}),
      echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: { ideal: SR } } });
    stream = await open();
    // 既定の入力が内蔵マイクなら、G2 FOUR を選び直す（名前は許可のあとで読める）
    const g2 = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === "audioinput" && /G2|ZOOM/i.test(d.label));
    if (g2 && !/G2|ZOOM/i.test(stream.getAudioTracks()[0].label)) { stream.getTracks().forEach(t => t.stop()); stream = await open(g2.deviceId); }
    const track = stream.getAudioTracks()[0], set = track.getSettings();
    ctx = new AudioContext(set.sampleRate ? { sampleRate: set.sampleRate } : {});
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, "tap", { channelCount: 2, channelCountMode: "max" });
    const mute = ctx.createGain(); mute.gain.value = 0;
    ctx.createMediaStreamSource(stream).connect(node).connect(mute).connect(ctx.destination);
    const s = rec = { kind: document.querySelector("[name=kind]:checked").value, stream, ctx, l: [], r: [], n: 0, ch: 0,
      sr: ctx.sampleRate, device: track.label, set, wake: null };
    node.port.onmessage = ({ data }) => {
      if (rec !== s) return;
      s.ch = Math.max(s.ch, data.length); s.l.push(data[0]); s.r.push(data[1] || data[0]); s.n += data[0].length;
      let p = 0; for (const c of data) for (const x of c) p = Math.max(p, Math.abs(x));
      s.peak = Math.max(p, (s.peak || 0) * 0.97);
      if (s.n >= REC_S * s.sr) stop();
    };
    track.addEventListener("ended", () => { if (rec === s) { close(s); say("recMsg", "録音が途切れました。接続を確かめて、録り直してください。", true); } });
    await ctx.resume();
    try { s.wake = await navigator.wakeLock.request("screen"); } catch { /* なくても録れる */ }
    $("rec").textContent = "止める"; $("rec").classList.add("on"); $("kinds").inert = true; $("cue").hidden = false;
    const tick = () => {
      if (rec !== s) return;
      $("lv").style.width = Math.max(0, Math.min(100, (db(s.peak || 0) + 60) / 0.6)) + "%";
      const t = s.n / s.sr, c = t < 1 ? -1 : (t - 1) % (PLAY + REST);
      $("cue").textContent = c < 0 ? "弦に触れずに待つ" : c < PLAY ? "弾いて伸ばす" : "手で止めて、静かに待つ";
      $("cue").className = "cue " + (c < 0 ? "" : c < PLAY ? "play" : "rest");
      say("recMsg", `${KINDS[s.kind]}を録っています（${Math.floor(t)} / ${REC_S} 秒）`);
      requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (ctx) ctx.close();
    rec = null;
    say("recMsg", e.name === "NotAllowedError" ? "マイクの使用が許可されていません。読み込み直して、「許可」を選んでください。" : `録音を始められませんでした（${e.message || e.name}）。`, true);
  }
  $("rec").disabled = false;
}
function close(s) {
  rec = null;
  s.stream.getTracks().forEach(t => t.stop()); s.ctx.close(); if (s.wake) s.wake.release().catch(() => {});
  $("rec").textContent = "録音する"; $("rec").classList.remove("on"); $("kinds").inert = false; $("cue").hidden = true; $("lv").style.width = "0";
}
const join = (a, n) => { const o = new Float32Array(n); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
function stop() {
  const s = rec; if (!s) return;
  close(s);
  if (s.n < 3 * s.sr) return say("recMsg", "短すぎます。3 秒以上録ってください。", true);
  const l = join(s.l, s.n), r = join(s.r, s.n);
  let peak = 0; for (let i = 0; i < s.n; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
  if (db(peak) < -50) return say("recMsg", `音が届いていません（${s.device || "機器の名前は不明"}）。G2 FOUR の接続を確かめて、録り直してください。`, true);
  const channels = channelState(l, r, s.ch), two = channels === "stereo" || channels === "same";
  const live = channels === "dead" && l.every(x => Math.abs(x) < 3e-5) ? r : l;
  const mono = reverb(live, two ? r : null, s.sr, false), st = two ? reverb(l, r, s.sr, true) : null;
  R.takes[s.kind] = { device: s.device, sr: s.sr, channels, ec: s.set.echoCancellation, peak: +db(peak).toFixed(1), mono, stereo: st,
    env: envDb(live, s.sr).filter((_, i) => i % 5 === 0).map(Math.round).join(" ") };  // 音量の動き（0.05 秒ごと）。うまく測れないときの手がかり
  blobs[s.kind] = wav(two ? [l, r] : [live], s.sr);
  save(); draw();
  say("recMsg", mono.stops < MIN_STOPS ? why(mono, s.kind) : `録れました（止めた所 ${mono.stops} か所）。`, mono.stops < MIN_STOPS);
  const next = ["dry", "room", "hall"].find(k => !R.takes[k]);
  if (next) document.querySelector(`[name=kind][value=${next}]`).checked = true;
}
$("rec").onclick = () => rec ? stop() : start();

// 止めた所が足りないとき、録った音から分かる理由
const MIN_STOPS = 4;
function why(v, kind) {
  const head = `測れた所が ${v.stops} か所だけでした。`, gap = Math.round(v.loud - v.noise);
  if (gap < 25) return `${head}弾いた音と静かなときの差が ${gap}dB しかありません。雑音が大きいか、音が鳴り続けています。GAIN を下げるか、歪みを切ったパッチで録り直してください。`;
  if (v.slow >= 3) return `${head}音がゆっくり消えています（${v.slow} か所）。合図で、手のひら全体を弦に当てて一気に止めてください。`;
  if (kind === "hall") return `${head}響きが大きく、止めた瞬間が分かりません。リバーブの MIX を半分くらいに下げて録り直してください。`;
  return `${head}弾き方のせいとは限りません。下の「結果をコピーする」を送ってください。音量の動きから原因を調べます。`;
}
const rvText = v => !v ? "測れません（ステレオで届いていないため）"
  : `${v.present ? "あり" : v.label === "unknown" ? "分からない" : v.label !== "none" ? "なし（左右に広がっていない）" : "なし"}`
    + (v.present ? `・${LABEL[v.label]}` : "") + (v.decay > 0 ? `（約 ${v.decay.toFixed(1)} 秒）` : "");

// ---- 分離 ----
$("sep").onclick = async () => {
  const f = $("song").files[0];
  if (!f) return say("sepMsg", "曲のファイルを選んでください。", true);
  $("sep").disabled = true; $("sepOut").replaceChildren();
  R.sep = { status: "running" }; save();   // ここで落ちると、次に開いたときに「落ちた」と分かる
  const t0 = performance.now();
  let wake = null, w = null;
  const fail = m => {
    R.sep = { status: "error", message: m }; say("sepMsg", `分離できませんでした: ${m}`, true); finish();
  };
  const finish = () => { if (w) w.terminate(); if (wake) wake.release().catch(() => {}); $("sep").disabled = false; save(); draw(); };
  try {
    try { wake = await navigator.wakeLock.request("screen"); } catch { /* なくても動く */ }
    say("sepMsg", "曲を読み込んでいます…");
    let buf = await new OfflineAudioContext(2, 1, SR).decodeAudioData(await f.arrayBuffer());
    const a = Math.max(0, Math.round((parseFloat($("from").value) || 0) * SR)), b = Math.min(buf.length, a + SEP_S * SR);
    if (b - a < 3 * SR) return fail("始める位置のあとに、3 秒以上の音がありません");
    const left = buf.getChannelData(0).slice(a, b), right = buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0).slice(a, b);
    buf = null;
    const before = wav([left, right], SR);
    w = new Worker("sep-worker.js", { type: "module" });
    w.onerror = e => fail(e.message || "計算の部品を読み込めませんでした");
    w.onmessage = ({ data: d }) => {
      if (d.type === "load") say("sepMsg", `分離モデルを読み込んでいます（${Math.round(d.got / 1e6)} / ${Math.round(d.total / 1e6)}MB）`);
      else if (d.type === "stage") say("sepMsg", d.stage === "init" ? "分離の準備をしています…" : `分離しています（${d.chunk} / ${d.chunks}）…`);
      else if (d.type === "error") fail(d.message);
      else {
        let peak = 0, bad = false;
        for (const c of [d.left, d.right]) for (const x of c) { if (!Number.isFinite(x)) bad = true; peak = Math.max(peak, Math.abs(x)); }
        if (bad) return fail("計算の結果が壊れています（数値でない値が出ました）");
        const run = d.times.reduce((x, y) => x + y, 0);
        R.sep = { status: "done", sec: (b - a) / SR, run: +run.toFixed(1), load: +d.loadS.toFixed(1), init: +d.initS.toFixed(1),
          total: +((performance.now() - t0) / 1000).toFixed(1), threads: d.threads, peak: +db(peak).toFixed(1) };
        const g = wav([d.left, d.right], SR);
        $("sepOut").replaceChildren(el("b", "元の音"), player(before), el("b", "ギターだけ"), player(g));
        say("sepMsg", "分離できました。聞いて、ギターが取り出せているか確かめてください。"); finish();
      }
    };
    w.postMessage({ left, right }, [left.buffer, right.buffer]);
  } catch (e) { fail(e.message || e.name); }
};

// ---- 結果 ----
function verdicts() {
  const { dry, room, hall } = R.takes, out = [], got = [dry, room, hall].filter(Boolean);
  const add = (cls, title, text) => out.push({ cls, title, text });
  if (!got.length) add("", "録音", "まだ試していません。");
  else if (got.some(t => t.channels === "stereo")) add("ok", "録音: ステレオで届きました", "左右の広がりも測れます。");
  else if (got.every(t => t.channels === "same")) add("warn", "録音: 左右が同じ音です", room || hall
    ? "リバーブをかけても左右が同じです。Safari がモノラルにまとめた可能性があります。" : "リバーブなしなら正常です。リバーブありを録ると、ステレオかどうか分かります。");
  else add("warn", "録音: モノラルで届きました", "左右の広がりは測れません。Safari の制限なので、PC＋Tailscale でも、iPhone で録る限り同じです。");
  const few = t => t && t.mono.stops < MIN_STOPS;
  if (few(dry) || few(hall)) add("warn", "長いリバーブ: まだ判定できません", `「${few(dry) ? "なし" : "長い"}」の録音で、止めた所が足りません。`);
  else if (dry && hall) {
    if (dry.mono.present) add("ng", "長いリバーブ: 区別できません", "リバーブなしの録音も「あり」と判定しました。");
    else if (hall.mono.present) add("ok", "長いリバーブ: 検出できました", "モノラルの音だけで判定できています。");
    else add("ng", "長いリバーブ: 検出できませんでした", "ステレオでなくても見つかるはずのものです。録り方を確かめて、もう一度試してください。");
  } else add("", "長いリバーブ", "「なし」と「長い」を録ると判定します。");
  if (few(dry) || few(room)) add("warn", "短いリバーブ: まだ判定できません", `「${few(dry) ? "なし" : "短い"}」の録音で、止めた所が足りません。`);
  else if (dry && room) {
    if (dry.stereo && dry.stereo.present) add("ng", "短いリバーブ: 区別できません", "リバーブなしの録音も「あり」と判定しました。");
    else if (room.stereo && room.stereo.present) add("ok", "短いリバーブ: 検出できました", "左右の広がりを使って判定できています。");
    else if (room.mono.present && !dry.mono.present) add("ok", "短いリバーブ: 検出できました", "モノラルの音だけで判定できています。");
    else if (room.channels !== "stereo") add("warn", "短いリバーブ: 検出できませんでした", "ステレオが必要な部分です。PC＋Tailscale に替えても、iPhone で録る限り同じです。G2 FOUR を PC につないで録ると測れます。");
    else add("ng", "短いリバーブ: 検出できませんでした", "ステレオで届いているのに見つかりませんでした。");
  } else add("", "短いリバーブ", "「なし」と「短い」を録ると判定します。");
  const s = R.sep;
  if (!s) add("", "ギターの分離", "まだ試していません。");
  else if (s.status === "done") add(s.peak < -60 ? "warn" : "ok", "ギターの分離: 動きました", `${Math.round(s.sec)} 秒の音に ${s.run} 秒（準備を入れて ${s.total} 秒）。`
    + (s.peak < -60 ? "ただし、ギターの音がほとんど出ていません。別の区間で試してください。" : ""));
  else if (s.status === "crashed") add("ng", "ギターの分離: 途中でページが落ちました", "メモリ不足の可能性があります。ほかのアプリとタブを閉じて、もう一度だけ試してください。");
  else if (s.status === "error") add("ng", "ギターの分離: 動きませんでした", s.message);
  return out;
}
function draw() {
  $("takes").replaceChildren(...Object.keys(KINDS).filter(k => R.takes[k]).map(k => {
    const t = R.takes[k], d = el("div", "", "take"), dl = el("dl");
    for (const [a, b] of [["届いた音", `${CHANNEL[t.channels]}・${(t.sr / 1000).toFixed(1)}kHz`], ["機器", t.device || "不明"], ["止めた所", `${t.mono.stops} か所`], ["モノラルで判定", rvText(t.mono)], ["左右の差も使う", rvText(t.stereo)]])
      dl.append(el("dt", a), el("dd", b));
    d.append(el("b", KINDS[k]), dl);
    if (blobs[k]) { const b = el("button", "この録音を保存する"); b.onclick = () => saveFile(blobs[k], `trial_${k}.wav`); d.append(player(blobs[k]), b); }
    return d;
  }));
  $("verdict").replaceChildren(...verdicts().map(v => { const d = el("div", "", "v " + v.cls); d.append(el("b", v.title), el("span", v.text)); return d; }));
}
$("copy").onclick = async () => {
  const text = verdicts().map(v => `・${v.title}\n　${v.text}`).join("\n") + "\n\n詳しい値\n" + JSON.stringify({ ...R, ua: navigator.userAgent });
  try { await navigator.clipboard.writeText(text); say("copyMsg", "コピーしました。チャットに貼り付けてください。"); }
  catch { say("copyMsg", "コピーできませんでした。この画面のスクリーンショットを送ってください。", true); }
};

if (R.sep && R.sep.status === "running") R.sep.status = "crashed";
save(); draw();
