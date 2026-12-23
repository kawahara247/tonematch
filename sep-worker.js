// ギターの分離（htdemucs_6s を ONNX にしたもの）。画面が固まらないよう、別のスレッドで動かす。
const MODEL = "https://huggingface.co/StemSplitio/htdemucs-6s-onnx/resolve/main/htdemucs_6s_fp16weights.onnx";
const CACHE = "tonematch-trial-model-v1";
const N = 343980, STRIDE = N - N / 4, GUITAR = 4;
const post = (type, x = {}, t = []) => self.postMessage({ type, ...x }, t);

async function loadModel() {
  let cache = null, res = null;
  try { cache = await caches.open(CACHE); res = await cache.match(MODEL); } catch { /* 保存できなくても続ける */ }
  const cached = !!res;
  if (!res) {
    res = await fetch(MODEL);
    if (!res.ok) throw new Error(`分離モデルを読み込めませんでした（HTTP ${res.status}）`);
  }
  const total = +res.headers.get("Content-Length") || 136e6;
  const parts = [], reader = res.body.getReader();
  let got = 0, shown = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (got - shown > 2e6) { shown = got; post("load", { got, total, cached }); }
  }
  const blob = new Blob(parts);
  parts.length = 0;
  if (cache && !cached) try { await cache.put(MODEL, new Response(blob)); } catch { /* 容量が足りないときは毎回読む */ }
  return new Uint8Array(await blob.arrayBuffer());
}

self.onmessage = async ({ data: { left, right } }) => {
  try {
    const t0 = performance.now();
    let model = await loadModel();
    const t1 = performance.now();
    post("stage", { stage: "init" });
    const ort = await import("./ort/ort.wasm.min.mjs");
    ort.env.wasm.wasmPaths = new URL("./ort/", self.location.href).href;
    const threads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    ort.env.wasm.numThreads = threads;
    // 最適化を入れると、準備だけでメモリが上限の 4GB に達して失敗する。切ると約 1.1GB で動く（PC の Chromium で測った）。
    // GPU（WebGPU）は、このモデルでは準備の段階で失敗したので使わない
    const sess = await ort.InferenceSession.create(model, {
      executionProviders: ["wasm"], graphOptimizationLevel: "disabled", enableCpuMemArena: false, enableMemPattern: false,
    });
    model = null;
    const t2 = performance.now();
    const len = left.length, n = Math.max(1, Math.ceil((len - N) / STRIDE) + 1);
    const out = [new Float32Array(len), new Float32Array(len)], weight = new Float32Array(len), times = [];
    for (let c = 0; c < n; c++) {
      post("stage", { stage: "run", chunk: c + 1, chunks: n });
      const s = c * STRIDE, m = Math.min(N, len - s), x = new Float32Array(2 * N);
      x.set(left.subarray(s, s + m), 0); x.set(right.subarray(s, s + m), N);
      const t = performance.now();
      const res = await sess.run({ mix: new ort.Tensor("float32", x, [1, 2, N]) });
      const y = res.stems.data;
      times.push((performance.now() - t) / 1000);
      for (let i = 0; i < m; i++) {
        const w = Math.min(i + 1, m - i);
        weight[s + i] += w;
        out[0][s + i] += w * y[2 * GUITAR * N + i];
        out[1][s + i] += w * y[(2 * GUITAR + 1) * N + i];
      }
      res.stems.dispose?.();
    }
    for (let i = 0; i < len; i++) { out[0][i] /= weight[i]; out[1][i] /= weight[i]; }
    post("done", { left: out[0], right: out[1], loadS: (t1 - t0) / 1000, initS: (t2 - t1) / 1000, times, threads },
      [out[0].buffer, out[1].buffer]);
  } catch (e) {
    post("error", { message: String((e && e.message) || e) });
  }
};
