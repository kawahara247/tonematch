// リバーブの判定。src/tonematch/tone_features.py の _reverb_stops・_reverb を JavaScript に移したもの。
// 違う点: ディレイは調べない（試すときは切ってもらう）。1 つの音の区切りは、音量の立ち上がりで決める。
// 実機の録音で「止めた所」が 1 つも見つからなかったので、次も変えた: 雑音の分を引いてから測る。静かになったあとの
// 小さな揺れを次の音と取り違えない。ゆっくり止めた所は、リバーブと区別できないので数だけ数える。
// 左右の差は、ミッドがほとんど無音の所では測らない（完全な無音を「広がっている」と取り違えないため）。

const HOP = 0.01, WIN = 0.02;
export const SET = { tailDb: -20, fallS: 0.15, tailRatio: 0.6, maxS: 8, sideDb: -30, edges: [0.22, 0.6, 1.8] };
const LABELS = ["none", "short", "medium", "long"];

const median = a => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function envDb(y, sr) {
  const win = Math.max(1, Math.round(WIN * sr)), hop = Math.max(1, Math.round(HOP * sr));
  const left = win >> 1, out = [];
  const sum = new Float64Array(y.length + 1);
  for (let i = 0; i < y.length; i++) sum[i + 1] = sum[i] + y[i] * y[i];
  for (let i = 0; i < y.length; i += hop) {
    const a = Math.max(0, i - left), b = Math.min(y.length, i - left + win);
    out.push(10 * Math.log10(Math.max(0, sum[b] - sum[a]) / win + 1e-12));
  }
  return out;
}

function theilSen(v) {
  const s = [];
  for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) s.push((v[j] - v[i]) / ((j - i) * HOP));
  return median(s);
}

function stops(raw, side) {
  const n = raw.length, at = q => { const s = [...raw].sort((a, b) => a - b); return s[Math.floor(q * (n - 1))]; };
  const noise = Math.max(at(0.02), -100), loud = at(0.9);
  // 雑音の分を引く（引ききれない分が残るので、雑音の 13dB 下までにする）
  const pn = 10 ** ((noise + 0.5) / 10);
  const e = raw.map(x => 10 * Math.log10(Math.max(10 ** (x / 10) - pn, pn / 20)));
  const floor = noise - 12;
  let slow = 0;
  const best = new Map();
  let t = 3, note = 0, from = 0;
  while (t < n - 4) {
    const pre = Math.max(...e.slice(t - 3, t + 1));
    if (pre < floor + 30) { t++; continue; }
    if (e[t + 3] > e[t] - 4) {
      // 0.12 秒で 8dB 以上下がるが、急ではない所
      if (t + 12 < n && e[t + 12] < e[t] - 8 && !e.slice(t, t + 10).some((x, i) => e[t + i + 3] <= x - 4)) { slow++; t += 60; } else t++;
      continue;
    }
    let j = t + 1, min = e[t];
    while (j < n && (e[j] <= min + 4 || e[j] < pre - 24)) { min = Math.min(min, e[j]); j++; }
    const d = e.slice(t, j).map(x => x - pre);
    if (d.length < 30) { t = Math.max(j, t + 1); continue; }
    const drop150 = median(d.slice(12, 18));
    const k5 = d.findIndex(x => x <= -5), k25 = d.findIndex(x => x <= -25);
    const fall = k5 >= 0 && k25 >= 0 ? (k25 - k5) * HOP : NaN;
    let late = d.slice(20, Math.min(d.length, 120));
    const below = late.findIndex(x => x <= floor + 6 - pre);
    if (below >= 0) late = late.slice(0, below);
    const slope = late.length >= 10 ? theilSen(late) : NaN;
    let sideDb = NaN;
    if (side) {
      let pm = 0, ps = 0, c = 0;
      for (let i = t + 12; i < t + Math.min(d.length, 100); i++) { pm += 10 ** (e[i] / 10); ps += 10 ** (side[i] / 10); c++; }
      if (pm / c > 1e-9) sideDb = 10 * Math.log10(Math.max(ps, 1e-20) / pm);
    }
    // 前の候補から後に 10dB 以上の立ち上がりがあれば、別の音
    for (let i = from; i + 5 <= t; i++) if (e[i + 5] - e[i] >= 10) { note++; break; }
    from = t;
    const depth = -Math.min(...d);
    if (!best.has(note) || depth > best.get(note).depth)
      best.set(note, { depth, drop150, fall, slope, lateS: late.length * HOP, side: sideDb });
    t = Math.max(j, t + 1);
  }
  return { list: [...best.values()], slow, noise, loud };
}

const hasTail = s => s.drop150 > SET.tailDb || s.fall > SET.fallS;
const rtOf = s => hasTail(s) && s.slope < 0 ? Math.min(-60 / s.slope, 20) : 3 * s.fall;

/** left, right: Float32Array（right は null 可）。useStereo が false なら左右の広がりを使わない。 */
export function reverb(left, right, sr, useStereo) {
  let mid = left, side = null;
  if (right) {
    mid = left.map((x, i) => (x + right[i]) / 2);
    if (useStereo) side = envDb(left.map((x, i) => (x - right[i]) / 2), sr);
  }
  const { list: st, ...info } = stops(envDb(mid, sr), side);
  if (!st.length) return { label: "unknown", present: false, stops: 0, tails: 0, decay: NaN, side: NaN, ...info };
  const tails = st.filter(hasTail), has = tails.length / st.length >= SET.tailRatio;
  const sd = median(st.map(s => s.side).filter(Number.isFinite));
  const wide = sd >= SET.sideDb, narrow = sd < SET.sideDb - 5;
  const rw = (has ? tails : st).map(s => [rtOf(s), Math.max(s.lateS, 0.1)]).filter(([r]) => Number.isFinite(r)).sort((a, b) => a[0] - b[0]);
  let rt = NaN;
  if (rw.length) {
    const half = rw.reduce((a, x) => a + x[1], 0) / 2;
    let c = 0;
    for (const [r, w] of rw) { c += w; if (c >= half) { rt = r; break; } }
  }
  let label = "none", present = false;
  if (has || wide) {
    const idx = Number.isFinite(rt) ? SET.edges.filter(x => x <= rt).length : 1;
    label = LABELS[Math.max(idx, 1)];
    present = true;
    if (rt > SET.maxS && !wide) { label = "unknown"; present = false; }
    else if (narrow) present = false;
  }
  return { label, present, stops: st.length, tails: tails.length, decay: rt, side: sd, ...info };
}

/** 届いた音の左右の状態: mono（1 チャンネル）・dead（片側だけ無音）・same（左右が同じ）・stereo（左右が違う） */
export function channelState(left, right, capture) {
  if (!right || capture === 1) return "mono";
  let pl = 0, pr = 0, pd = 0;
  for (let i = 0; i < left.length; i++) {
    pl = Math.max(pl, Math.abs(left[i])); pr = Math.max(pr, Math.abs(right[i])); pd = Math.max(pd, Math.abs(left[i] - right[i]));
  }
  const dead = 10 ** (-90 / 20);
  if ((pl < dead) !== (pr < dead)) return "dead";
  return pd < 1e-6 ? "same" : "stereo";
}
