/* Phase 3: the handwriting reader (TrOCR small, handwritten). Runs entirely in this browser.
   The model files live in the browser's own storage. They can be downloaded from the internet
   (at home) or loaded from a "reader file" saved on another computer. */
const Reader = (() => {
  const MODEL = 'Xenova/trocr-small-handwritten';
  const PREFIX = 'https://huggingface.co/' + MODEL + '/resolve/main/';
  const CACHE = 'transformers-cache';
  let lib = null, pipe = null, status = 'off', detail = '', onChange = () => {};
  const set = (s, d = '') => { status = s; detail = d; onChange(); };

  async function loadLib() {
    if (lib) return lib;
    lib = await import(new URL('lib/transformers/transformers.min.js', location.href).href);
    const env = lib.env;
    env.allowLocalModels = false; env.useBrowserCache = true;
    env.backends.onnx.wasm.wasmPaths = new URL('lib/transformers/', location.href).href;
    env.backends.onnx.wasm.numThreads = 1;
    return lib;
  }
  async function cachedFiles() {
    if (!('caches' in window)) return [];
    try { const c = await caches.open(CACHE); return (await c.keys()).map(r => r.url).filter(u => u.startsWith(PREFIX)); } catch { return []; }
  }
  async function start(allowNetwork) {
    if (status === 'loading' || status === 'ready') return;
    set('loading', allowNetwork ? 'Downloading the reader…' : 'Starting the reader…');
    try {
      const L = await loadLib(); L.env.allowRemoteModels = !!allowNetwork;
      const seen = {};
      const progress = p => {
        if (p.status === 'progress' && p.total) { seen[p.file] = [p.loaded, p.total];
          const [a, b] = Object.values(seen).reduce((s, v) => [s[0] + v[0], s[1] + v[1]], [0, 0]);
          set('loading', `Downloading the reader… ${Math.round(a / 1e6)} of ${Math.round(b / 1e6)} MB`); }
      };
      try { navigator.storage?.persist?.(); } catch { }
      pipe = await L.pipeline('image-to-text', MODEL, { dtype: 'q8', device: 'wasm', progress_callback: progress });
      set('ready', 'Ready');
    } catch (err) {
      console.error(err); pipe = null;
      set('off', allowNetwork ? 'Could not download the reader. This network may block huggingface.co; try at home and use "Save reader file".' : 'The reader is not on this computer yet.');
    }
  }
  async function read(url) {
    if (!pipe) throw new Error('reader not ready');
    const out = await pipe(url);
    return (out?.[0]?.generated_text || '').trim();
  }
  async function exportFile() {
    const c = await caches.open(CACHE), zip = new JSZip(), urls = await cachedFiles();
    if (!urls.length) throw new Error('nothing cached');
    for (const u of urls) zip.file(u.slice(PREFIX.length), await (await c.match(u)).arrayBuffer());
    zip.file('READ ME.txt', 'Handwriting reader for Scan & Grade (' + MODEL + '). Load it with "Load reader file" in Setup.');
    return zip.generateAsync({ type: 'uint8array' });
  }
  async function importFile(file) {
    set('loading', 'Loading the reader file…');
    try {
      const zip = await JSZip.loadAsync(file), c = await caches.open(CACHE); let n = 0;
      for (const [path, entry] of Object.entries(zip.files)) {
        if (entry.dir || path.startsWith('READ ME')) continue;
        const type = path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
        await c.put(PREFIX + path, new Response(await entry.async('arraybuffer'), { headers: { 'Content-Type': type } })); n++;
      }
      if (!n) throw new Error('empty');
      status = 'off'; await start(false);
    } catch (err) { console.error(err); set('off', 'That file is not a Scan & Grade reader file.'); }
  }
  async function init() { if ((await cachedFiles()).length) start(false); else set('off', 'Not on this computer yet.'); }

  return {
    init, start, read, exportFile, importFile, cachedFiles,
    get status() { return status; }, get detail() { return detail; },
    set onChange(f) { onChange = f; },
    // for testing without the model: Reader.mock(fn) where fn(url, job) returns text
    mock(fn) { pipe = { mock: true }; read = async (u, j) => fn(u, j); this.read = read; set('ready', 'Ready (test reader)'); },
  };
})();
