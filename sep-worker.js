// ギターの分離（htdemucs_6s を ONNX にしたもの）。Python とは別のスレッドで動かす。
const REPO = "https://huggingface.co/StemSplitio/htdemucs-6s-onnx/resolve/", FILE = "/htdemucs_6s_fp16weights.onnx";
const SOURCE = REPO + "49df9b6989cf2150840ea65b0bef77a2e471b678" + FILE;  // 中身が替わらないよう、版を決めて読む
const MODEL = REPO + "main" + FILE;              // iPhone に残すときの名前（前から残してあるものを使えるよう、変えない）
const SIZE = 136428532, SHA256 = "7ce55792e2231c93fbf92de95f5fd5b3a5e6c89f7db690dfd693e8f1dce56869";
const CACHE = "tonematch-model-v1";
const N = 343980, STRIDE = N - N / 4;            // 7.8 秒ずつ、1/4 を重ねて分ける
const GUITAR = 4, BACKING = [0, 1, 3, 5];        // drums, bass, other, vocals, guitar, piano。伴奏は separate.py の BACKING_STEMS と同じ
const post = (type, x = {}, t = []) => self.postMessage({ type, ...x }, t);

// 中身を最後まで読み、大きさと SHA-256 が合えば返す。途中で切れている・壊れているなら null
async function readModel(res, progress) {
  const bytes = new Uint8Array(SIZE), reader = res.body.getReader();
  let got = 0, shown = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > SIZE) { reader.cancel().catch(() => {}); return null; }
    bytes.set(value, got); got += value.length;
    if (progress && got - shown > 2e6) { shown = got; post("load", { got, total: SIZE }); }
  }
  if (got !== SIZE) return null;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, b => b.toString(16).padStart(2, "0")).join("") === SHA256 ? bytes : null;
}

async function loadModel() {
  let cache = null;
  try {
    cache = await caches.open(CACHE);
    const saved = await cache.match(MODEL), bytes = saved && await readModel(saved, false);
    if (bytes) return bytes;
  } catch { /* 読めない・保存できないときは、読み込み直す */ }
  // 残してあったものが壊れていたら、それだけを消して取り直す（録音や結果には触らない）
  try { await cache?.delete(MODEL); } catch { /* 消せなくても、あとで上書きする */ }
  let bytes = null;
  for (let i = 0; i < 2 && !bytes; i++) {        // 途中で切れたら、もう 1 回だけ
    let res;
    try { res = await fetch(SOURCE, { cache: "no-store" }); } catch { throw new Error("分離モデルを読み込めませんでした。ネットにつないで、もう一度試してください"); }
    if (!res.ok) throw new Error(`分離モデルを読み込めませんでした（HTTP ${res.status}）`);
    try { bytes = await readModel(res, true); } catch { /* 通信が切れた */ }
  }
  if (!bytes) throw new Error("分離モデルを最後まで読み込めませんでした。電波のよい所で、もう一度試してください");
  if (cache) try { await cache.put(MODEL, new Response(bytes)); } catch { /* 容量が足りないときは毎回読む */ }
  return bytes;
}

self.onmessage = async ({ data: { left, right } }) => {
  try {
    let model = await loadModel();
    post("init");
    const ort = await import("./ort/ort.wasm.min.mjs");
    ort.env.wasm.wasmPaths = new URL("./ort/", self.location.href).href;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    // 最適化を入れると、準備だけでメモリが上限の 4GB に達して失敗する。切ると約 1.1GB で動く（PC の Chromium で測った）
    const sess = await ort.InferenceSession.create(model, {
      executionProviders: ["wasm"], graphOptimizationLevel: "disabled", enableCpuMemArena: false, enableMemPattern: false,
    });
    model = null;
    const len = left.length, n = Math.max(1, Math.ceil((len - N) / STRIDE) + 1), t0 = performance.now();
    const out = Array.from({ length: 4 }, () => new Float32Array(len)), weight = new Float32Array(len);
    for (let c = 0; c < n; c++) {
      post("run", { chunk: c + 1, chunks: n, seconds: (performance.now() - t0) / 1000 });
      const s = c * STRIDE, m = Math.min(N, len - s), x = new Float32Array(2 * N);
      x.set(left.subarray(s, s + m), 0); x.set(right.subarray(s, s + m), N);
      const { stems } = await sess.run({ mix: new ort.Tensor("float32", x, [1, 2, N]) });
      const y = stems.data;
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < m; i++) {
        const w = Math.min(i + 1, m - i);
        out[ch][s + i] += w * y[(2 * GUITAR + ch) * N + i];
        let b = 0;
        for (const k of BACKING) b += y[(2 * k + ch) * N + i];
        out[2 + ch][s + i] += w * b;
        if (!ch) weight[s + i] += w;
      }
      stems.dispose?.();
    }
    for (const o of out) for (let i = 0; i < len; i++) {
      o[i] /= weight[i];
      if (!Number.isFinite(o[i])) throw new Error("計算の結果が壊れています（数値でない値が出ました）");
    }
    post("done", { stems: out, seconds: (performance.now() - t0) / 1000 }, out.map(o => o.buffer));
  } catch (e) {
    post("error", { message: String((e && e.message) || e) });
  }
};
