// Python（Pyodide）で ToneMatch を動かす。録音や結果は IndexedDB に残す。
import { loadPyodide } from "./py/pyodide.mjs";
const ROOT = "/home/tonematch", LIB = "/lib/tonematch";
const PACKAGES = ["numpy", "scipy", "matplotlib", "pyyaml", "soundfile", "soxr", "jinja2", "click", "msgpack"];
let py, ios;

const sync = load => new Promise((ok, ng) => py.FS.syncfs(load, e => e ? ng(e) : ok()));

async function start() {
  const step = (text, at) => postMessage({ type: "step", text, at });
  step("Python を準備しています", 0.05);
  py = await loadPyodide({ indexURL: new URL("./py/", self.location.href).href });
  step("計算の部品を読み込んでいます", 0.25);
  await py.loadPackage(PACKAGES, { messageCallback() {}, checkIntegrity: false });
  step("ToneMatch を読み込んでいます", 0.7);
  const r = await fetch(new URL("./tonematch.zip", self.location.href));
  if (!r.ok) throw new Error(`ToneMatch を読み込めませんでした（HTTP ${r.status}）`);
  py.FS.mkdirTree(LIB); py.FS.mkdirTree(ROOT);
  py.unpackArchive(await r.arrayBuffer(), "zip", { extractDir: LIB });
  const font = await fetch(new URL("./py/ipaexg.ttf", self.location.href));
  if (font.ok) py.FS.writeFile(LIB + "/ipaexg.ttf", new Uint8Array(await font.arrayBuffer()));
  py.FS.mount(py.FS.filesystems.IDBFS, {}, ROOT);
  await sync(true);
  step("画面を準備しています", 0.85);
  py.runPython(`import sys; sys.path[:0] = ["${LIB}", "${LIB}/src", "${LIB}/site"]`);
  ios = py.pyimport("tonematch_ios");
  ios.start(ROOT);
}

const calls = {
  async http({ method, url, headers, body, prefix }) {
    const h = py.toPy(Object.fromEntries(headers)), b = py.toPy(new Uint8Array(body || 0));
    const bytes = b.tobytes(), res = ios.handle(method, url, h, bytes, prefix);
    const [status, hdrs, data] = [res.get(0), res.get(1).toJs(), res.get(2)];
    const buf = data.getBuffer("u8"), out = buf.data.slice().buffer;
    buf.release(); for (const p of [h, b, bytes, data, res]) p.destroy?.();
    if (method !== "GET" && method !== "HEAD") await sync(false);
    return [{ status, headers: hdrs, body: out }, [out]];
  },
  // 解析を動かす。分離が要るなら、その音を返す
  async job({ id }) {
    const r = ios.run_job(id);
    await sync(false);
    if (!r) return [{ need: null }];
    const get = k => { const p = r.get(k), b = p.getBuffer("f32"), a = b.data.slice(); b.release(); p.destroy(); return a; };
    const need = { key: r.get("key"), left: get("left"), right: get("right") };
    r.destroy();
    return [{ need }, [need.left.buffer, need.right.buffer]];
  },
  // バックアップ（backup.js から使う）
  async files({ include }) { return [ios.backup_files(JSON.stringify(include))]; },
  async read({ path }) { const a = py.FS.readFile(`${ROOT}/${path}`); return [a.buffer, [a.buffer]]; },
  async write({ path, body }) { ios.check_path(path); py.FS.mkdirTree(`${ROOT}/${path}`.replace(/\/[^/]*$/, "")); py.FS.writeFile(`${ROOT}/${path}`, new Uint8Array(body)); return [{}]; },
  async keep() { await sync(false); return [{}]; },
  async stems({ key, stems }) {
    ios.add_stems(key, ...stems);
    return [{}];
  },
};

let chain = start().then(() => postMessage({ type: "ready" }), e => { postMessage({ type: "failed", message: String(e.message || e).trim().split("\n").pop() }); throw e; });
chain.catch(() => {});
self.onmessage = ({ data }) => {
  chain = chain.then(async () => {
    try {
      const [result, transfer] = await calls[data.call](data);
      postMessage({ type: "result", id: data.id0, result }, transfer || []);
    } catch (e) {
      console.error(e);
      postMessage({ type: "result", id: data.id0, error: String(e.message || e).trim().split("\n").pop() });
    }
  });
};
