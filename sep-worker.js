// ギターの分離（htdemucs_6s を ONNX にしたもの）。Python とは別のスレッドで動かす。
const MODEL = "https://huggingface.co/StemSplitio/htdemucs-6s-onnx/resolve/main/htdemucs_6s_fp16weights.onnx";
const CACHE = "tonematch-model-v1";
const N = 343980, STRIDE = N - N / 4;            // 7.8 秒ずつ、1/4 を重ねて分ける
const GUITAR = 4, BACKING = [0, 1, 3, 5];        // drums, bass, other, vocals, guitar, piano。伴奏は separate.py の BACKING_STEMS と同じ
const post = (type, x = {}, t = []) => self.postMessage({ type, ...x }, t);

async function loadModel() {
  let cache = null, res = null;
  try { cache = await caches.open(CACHE); res = await cache.match(MODEL); } catch { /* 保存できなくても続ける */ }
  const cached = !!res;
  if (!res) {
    try { res = await fetch(MODEL); } catch { throw new Error("分離モデルを読み込めませんでした。最初の 1 回はネットにつないでください"); }
    if (!res.ok) throw new Error(`分離モデルを読み込めませんでした（HTTP ${res.status}）`);
  }
  const total = +res.headers.get("Content-Length") || 136e6;
  const parts = [], reader = res.body.getReader();
  let got = 0, shown = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (!cached && got - shown > 2e6) { shown = got; post("load", { got, total }); }
  }
  const blob = new Blob(parts);
  parts.length = 0;
  if (cache && !cached) try { await cache.put(MODEL, new Response(blob)); } catch { /* 容量が足りないときは毎回読む */ }
  return new Uint8Array(await blob.arrayBuffer());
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
