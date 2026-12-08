/* Phase 3: the handwriting reader (TrOCR, handwritten). Runs entirely in this browser.
   Two sizes. The model files live in the browser's own storage; they can be downloaded from the
   internet (at home) or loaded from a "reader file" saved on another computer.
   Two ways to use it:
     read(url)          -> free reading of a line of handwriting
     score(url, texts)  -> how well each candidate text matches the handwriting (higher = better) */
const Reader = (() => {
  const MODELS = {
    standard: { id: 'Xenova/trocr-small-handwritten', label: 'Standard (about 250 MB, faster)' },
    large: { id: 'Xenova/trocr-base-handwritten', label: 'Large (roughly 1+ GB, slower, reads better)' },
  };
  const CACHE = 'transformers-cache';
  let lib = null, pipe = null, status = 'off', detail = '', choice = 'standard', onChange = () => {}, mockFns = null;
  const set = (s, d = '') => { status = s; detail = d; onChange(); };
  const prefix = c => 'https://huggingface.co/' + MODELS[c].id + '/resolve/main/';

  async function loadLib() {
    if (lib) return lib;
    lib = await import(new URL('lib/transformers/transformers.min.js', location.href).href);
    const env = lib.env;
    env.allowLocalModels = false; env.useBrowserCache = true;
    env.backends.onnx.wasm.wasmPaths = new URL('lib/transformers/', location.href).href;
    env.backends.onnx.wasm.numThreads = 1;
    return lib;
  }
  async function cachedFiles(c = choice) {
    if (!('caches' in window)) return [];
    try { const k = await caches.open(CACHE); return (await k.keys()).map(r => r.url).filter(u => u.startsWith(prefix(c))); } catch { return []; }
  }
  async function start(allowNetwork) {
    if (status === 'loading' || (status === 'ready' && pipe)) return;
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
      pipe = await L.pipeline('image-to-text', MODELS[choice].id, { dtype: 'fp32', device: 'wasm', progress_callback: progress });
      set('ready', 'Ready');
    } catch (err) {
      console.error(err); pipe = null;
      set('off', allowNetwork ? 'Could not download the reader. This network may block huggingface.co; try at home and use "Save reader file". (' + String(err.message || err).slice(0, 120) + ')' : 'This reader is not on this computer yet.');
    }
  }
  async function pixels(url) { const img = await lib.RawImage.read(url); return (await pipe.processor(img)).pixel_values; }

  async function read(url, maxTokens = 32) {
    if (mockFns) return mockFns.read(url, maxTokens);
    if (!pipe) throw new Error('reader not ready');
    const pv = await pixels(url);
    const out = await pipe.model.generate({ inputs: pv, max_new_tokens: maxTokens });
    return (pipe.tokenizer.batch_decode(out, { skip_special_tokens: true })[0] || '').trim();
  }

  // Average log-probability of each candidate text given the image. The image is encoded once;
  // the candidates are run through the decoder in small batches.
  async function score(url, texts) {
    if (mockFns) return mockFns.score(url, texts);
    if (!pipe) throw new Error('reader not ready');
    const pv = await pixels(url), m = pipe.model, tok = pipe.tokenizer;
    const enc = await m.sessions.model.run({ pixel_values: pv.ort_tensor });
    const hs = enc.last_hidden_state, [, Sq, D] = hs.dims, H = hs.data;
    const cfg = m.config, start = cfg.decoder_start_token_id ?? 2, eos = cfg.eos_token_id ?? 2, pad = cfg.pad_token_id ?? 1;
    const ids = texts.map(t => tok.encode(t, { add_special_tokens: false }));
    const scores = [];
    for (let b = 0; b < texts.length; b += 6) {
      const chunk = ids.slice(b, b + 6), N = chunk.length, L = Math.max(...chunk.map(t => t.length)) + 1;
      const inp = new BigInt64Array(N * L), hid = new Float32Array(N * Sq * D);
      chunk.forEach((t, i) => { const seq = [start, ...t]; for (let j = 0; j < L; j++) inp[i * L + j] = BigInt(j < seq.length ? seq[j] : pad); hid.set(H, i * Sq * D); });
      const out = await m.forward({ encoder_outputs: new lib.Tensor('float32', hid, [N, Sq, D]), decoder_input_ids: new lib.Tensor('int64', inp, [N, L]) });
      const lg = out.logits, V = lg.dims[2], d = lg.data;
      chunk.forEach((t, i) => {
        const target = [...t, eos]; let s = 0;
        for (let j = 0; j < target.length; j++) {
          const off = (i * L + j) * V; let mx = -Infinity;
          for (let v = 0; v < V; v++) if (d[off + v] > mx) mx = d[off + v];
          let se = 0; for (let v = 0; v < V; v++) se += Math.exp(d[off + v] - mx);
          s += d[off + target[j]] - mx - Math.log(se);
        }
        scores.push(s / target.length);
      });
    }
    return scores;
  }

  async function exportFile() {
    const k = await caches.open(CACHE), zip = new JSZip(), urls = await cachedFiles();
    if (!urls.length) throw new Error('nothing cached');
    for (const u of urls) zip.file(u.slice(prefix(choice).length), await (await k.match(u)).arrayBuffer());
    zip.file('reader-model.txt', choice);
    return zip.generateAsync({ type: 'uint8array' });
  }
  async function importFile(file) {
    set('loading', 'Loading the reader file…');
    try {
      const zip = await JSZip.loadAsync(file), k = await caches.open(CACHE);
      const which = zip.file('reader-model.txt') ? (await zip.file('reader-model.txt').async('string')).trim() : 'standard';
      if (!MODELS[which]) throw new Error('unknown model');
      let n = 0;
      for (const [path, entry] of Object.entries(zip.files)) {
        if (entry.dir || path === 'reader-model.txt' || path.startsWith('READ ME')) continue;
        const type = path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
        await k.put(prefix(which) + path, new Response(await entry.async('arraybuffer'), { headers: { 'Content-Type': type } })); n++;
      }
      if (!n) throw new Error('empty');
      choice = which; pipe = null; status = 'off'; onChoice(which); await start(false);
    } catch (err) { console.error(err); set('off', 'That file is not a Scan & Grade reader file.'); }
  }
  let onChoice = () => {};
  async function init(c) {
    choice = MODELS[c] ? c : 'standard'; pipe = null; status = 'off';
    if ((await cachedFiles()).length) start(false); else set('off', 'This reader is not on this computer yet.');
  }

  return {
    MODELS, init, start, read: (...a) => read(...a), score: (...a) => score(...a), exportFile, importFile, cachedFiles,
    get status() { return status; }, get detail() { return detail; }, get choice() { return choice; },
    set onChange(f) { onChange = f; }, set onChoice(f) { onChoice = f; },
    // testing without the model: Reader.mock({ read(url,max), score(url,texts) })
    mock(fns) { mockFns = fns; pipe = { mock: true }; set('ready', 'Ready (test reader)'); },
  };
})();
