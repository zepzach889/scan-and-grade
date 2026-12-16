/* Scan processing: find corner brackets, straighten each page, read the page ID,
   read bubbles and cut out answer areas. Everything runs locally in the browser. */
const Vision = (() => {
  const DPI = 150, S = DPI / 72;

  function grayOf(canvas) {
    const { width: w, height: h } = canvas;
    const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 299 + d[j + 1] * 587 + d[j + 2] * 114) / 1000;
    return { g, w, h };
  }

  // Soften the page slightly (a 5-pixel box blur). Copiers that scan in black-and-white "halftone" or
  // dithered modes turn gray ink and thin lines into scattered dots; blurring turns the dots back into gray.
  function smooth(G, r = 2) {
    const { g, w, h } = G, t = new Float32Array(w * h), o = new Uint8Array(w * h), n = 2 * r + 1;
    for (let y = 0; y < h; y++) { const row = y * w; let s = 0;
      for (let x = -r; x <= r; x++) s += g[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) { t[row + x] = s / n; s += g[row + Math.min(w - 1, x + r + 1)] - g[row + Math.max(0, x - r)]; } }
    for (let x = 0; x < w; x++) { let s = 0;
      for (let y = -r; y <= r; y++) s += t[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) { o[y * w + x] = s / n; s += t[Math.min(h - 1, y + r + 1) * w + x] - t[Math.max(0, y - r) * w + x]; } }
    return { g: o, w, h };
  }

  function levels(G) {
    const hist = new Uint32Array(256), step = 7;
    for (let i = 0; i < G.g.length; i += step) hist[G.g[i]]++;
    const n = Math.ceil(G.g.length / step);
    const pct = p => { let c = 0; for (let v = 0; v < 256; v++) { c += hist[v]; if (c >= p * n) return v; } return 255; };
    const bg = pct(0.6), dark = pct(0.004);
    return { bg, dark, thr: bg - 0.4 * (bg - dark) };
  }

  // Look in each corner for an L-shaped mark; return its outer corner point (scan pixels).
  function findBrackets(G, key, scale) {
    const { g, w, h } = G, L = levels(G);
    const R = Math.round(1.4 * 72 * scale), arm = key.brackets.arm * scale;
    const found = {};
    const regions = { TL: [0, 0], TR: [w - R, 0], BL: [0, h - R], BR: [w - R, h - R] };
    for (const [k, [x0, y0]] of Object.entries(regions)) {
      const seen = new Uint8Array(R * R); let best = null;
      const dark = (x, y) => g[(y0 + y) * w + x0 + x] < L.thr;
      for (let y = 0; y < R; y++) for (let x = 0; x < R; x++) {
        if (seen[y * R + x] || !dark(x, y)) continue;
        // flood fill one component
        const stack = [x, y]; seen[y * R + x] = 1;
        let minx = x, maxx = x, miny = y, maxy = y, area = 0, pts = [];
        while (stack.length) {
          const cy = stack.pop(), cx = stack.pop(); area++; pts.push(cx, cy);
          if (cx < minx) minx = cx; if (cx > maxx) maxx = cx; if (cy < miny) miny = cy; if (cy > maxy) maxy = cy;
          for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
            if (nx < 0 || ny < 0 || nx >= R || ny >= R || seen[ny * R + nx] || !dark(nx, ny)) continue;
            seen[ny * R + nx] = 1; stack.push(nx, ny);
          }
          if (area > 20000) break;
        }
        const bw = maxx - minx + 1, bh = maxy - miny + 1;
        if (bw < 0.7 * arm || bw > 1.6 * arm || bh < 0.7 * arm || bh > 1.6 * arm || area > 0.5 * bw * bh || area < 0.08 * bw * bh) continue;
        const left = k[1] === 'L', top = k[0] === 'T';
        const cx = left ? minx : maxx, cy = top ? miny : maxy;
        // the elbow must actually be inked: an L has ink near its outer corner along both edges
        let edgeA = 0, edgeB = 0;
        for (let i = 0; i < pts.length; i += 2) {
          if (Math.abs(pts[i] - cx) <= 3) edgeA++;
          if (Math.abs(pts[i + 1] - cy) <= 3) edgeB++;
        }
        if (edgeA < 0.5 * arm || edgeB < 0.5 * arm) continue;
        const dist = Math.abs(x0 + cx - (left ? 0 : w)) + Math.abs(y0 + cy - (top ? 0 : h));
        if (!best || dist < best.dist) best = { dist, p: [x0 + cx, y0 + cy] };
      }
      if (best) found[k] = best.p;
    }
    return found;
  }

  // expected outer corner of each bracket in canonical pixels
  function expected(key, side) {
    const H = key.pageSize[1], lw = (key.brackets.lineWidth || 2.2) / 2, out = {};
    for (const [k, [x, y]] of Object.entries(key.brackets[side])) {
      const ox = k[1] === 'L' ? -lw : lw, oy = k[0] === 'T' ? lw : -lw;
      out[k] = [(x + ox) * S, (H - y - oy) * S];
    }
    return out;
  }

  function solveAffine(src, dst) {  // dst = M * src, 3 points
    const A = src.map(([x, y]) => [x, y, 1]);
    const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D = det(A); if (Math.abs(D) < 1e-6) return null;
    const solve = b => [0, 1, 2].map(c => det(A.map((row, i) => row.map((v, j) => j === c ? b[i] : v))) / D);
    const [a, c, e] = solve(dst.map(p => p[0])), [b, d, f] = solve(dst.map(p => p[1]));
    return [a, b, c, d, e, f];
  }
  function solveSimilarity(src, dst) {
    const [p1, p2] = src, [q1, q2] = dst;
    const sx = p2[0] - p1[0], sy = p2[1] - p1[1], tx = q2[0] - q1[0], ty = q2[1] - q1[1];
    const den = sx * sx + sy * sy; if (den < 1) return null;
    const a = (sx * tx + sy * ty) / den, b = (sx * ty - sy * tx) / den;
    return [a, b, -b, a, q1[0] - (a * p1[0] - b * p1[1]), q1[1] - (b * p1[0] + a * p1[1])];
  }

  // Which scan corner corresponds to which layout corner, for each way a page can arrive
  const HYP = [
    { side: 'front', map: { TR: 'TR', BL: 'BL', BR: 'BR' } },
    { side: 'back', map: { TL: 'TL', BL: 'BL', BR: 'BR' } },
    { side: 'front', map: { BL: 'TR', TR: 'BL', TL: 'BR' }, flipped: true },
    { side: 'back', map: { BR: 'TL', TR: 'BL', TL: 'BR' }, flipped: true },
  ];

  function warp(scan, M, key) {
    const W = Math.round(key.pageSize[0] * S), H = Math.round(key.pageSize[1] * S);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
    x.setTransform(...M); x.imageSmoothingQuality = 'high'; x.drawImage(scan, 0, 0); x.setTransform(1, 0, 0, 1, 0, 0);
    return c;
  }

  function darknessAt(G, bg, cx, cy, rad) {   // mean darkness 0..1 in a disk
    let s = 0, n = 0; const r2 = rad * rad;
    for (let y = Math.floor(cy - rad); y <= cy + rad; y++) for (let x = Math.floor(cx - rad); x <= cx + rad; x++) {
      if (x < 0 || y < 0 || x >= G.w || y >= G.h || (x - cx) ** 2 + (y - cy) ** 2 > r2) continue;
      s += Math.max(0, bg - G.g[y * G.w + x]); n++;
    }
    return n ? s / n / Math.max(1, bg) : 0;
  }

  // mean darkness of a small box, nudged a few pixels around to allow for slight misalignment
  function boxDark(G, bg, cx, cy, hw, hh) {
    let best = 0;
    for (let oy = -3; oy <= 3; oy += 1.5) for (let ox = -3; ox <= 3; ox += 1.5) {
      let s = 0, n = 0;
      for (let y = Math.round(cy + oy - hh); y <= cy + oy + hh; y++) for (let x = Math.round(cx + ox - hw); x <= cx + ox + hw; x++) {
        if (x < 0 || y < 0 || x >= G.w || y >= G.h) continue; s += Math.max(0, bg - G.g[y * G.w + x]); n++;
      }
      if (n && s / n > best) best = s / n;
    }
    return best / Math.max(1, bg);
  }
  // the 13 tick darkness values along the page-ID row
  function tickVals(G, key) {
    const t = key.ticks, H = key.pageSize[1], L = levels(G), vals = [];
    for (let i = 0; i < 13; i++) vals.push(boxDark(G, L.bg, (t.x0 + i * t.step + t.w / 2) * S, (H - t.y - t.h / 2) * S, t.w * S * 0.25, t.h * S * 0.25));
    return vals;
  }
  // guard ticks (0, 1, 12) are always printed: judge the others against them, not against the darkest spot
  function readTicks(G, key) {
    const vals = tickVals(G, key), guards = [vals[0], vals[1], vals[12]].sort((a, b) => a - b), on = guards[1];
    if (on < 0.1) return null;
    const bits = vals.map(v => v > 0.5 * on ? 1 : 0);
    if (!(bits[0] && bits[1] && bits[12])) return null;
    const page = bits[2] * 8 + bits[3] * 4 + bits[4] * 2 + bits[5];
    const code = bits.slice(6, 12).reduce((a, b) => a * 2 + b, 0);
    return { page, code };
  }
  const expectBits = (page, code) => [1, 1, (page >> 3) & 1, (page >> 2) & 1, (page >> 1) & 1, page & 1, ...[5, 4, 3, 2, 1, 0].map(i => (code >> i) & 1), 1];
  // how well the tick row matches a given page and code (0..13), for pages fixed by hand
  function tickMatch(G, key, page) {
    const vals = tickVals(G, key), mx = Math.max(...vals); if (mx < 0.08) return 0;
    const want = expectBits(page, key.code);
    return vals.reduce((a, v, i) => a + ((v > 0.45 * mx ? 1 : 0) === want[i] ? 1 : 0), 0);
  }

  function crop(canvas, key, box, pad = 6) {
    const H = key.pageSize[1], [x0, y0, x1, y1] = box;
    const X = Math.max(0, x0 * S - pad), Y = Math.max(0, (H - y1) * S - pad);
    const w = Math.min(canvas.width - X, (x1 - x0) * S + 2 * pad), h = Math.min(canvas.height - Y, (y1 - y0) * S + 2 * pad);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(canvas, X, Y, w, h, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.82);
  }

  // darkness in a ring just outside the printed bubble (catches circled answers); skips the side facing the answer text
  function ringAt(G, bg, cx, cy, r) {
    let s = 0, n = 0; const r0 = r * 1.18, r1 = r * 1.62;
    for (let y = Math.floor(cy - r1); y <= cy + r1; y++) for (let x = Math.floor(cx - r1); x <= cx + r1; x++) {
      const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy);
      if (d < r0 || d > r1 || x < 0 || y < 0 || x >= G.w || y >= G.h) continue;
      if (dx > 0 && Math.abs(dy) < dx * 0.7) continue;
      s += Math.max(0, bg - G.g[y * G.w + x]); n++;
    }
    return n ? s / n / Math.max(1, bg) : 0;
  }
  function bubbleValues(G, key, q) {
    const H = key.pageSize[1], L = levels(G), v = {};
    for (const [letter, [cx, cy, r]] of Object.entries(q.bubbles)) {
      const X = cx * S, Y = (H - cy) * S, R = r * S;
      v[letter] = { fill: darknessAt(G, L.bg, X, Y, R * 0.6), ring: ringAt(G, L.bg, X, Y, R) };
    }
    return v;
  }
  function readBubbles(G, key, q) {
    const v = bubbleValues(G, key, q), ks = Object.keys(v);
    const med = a => { const b = a.slice().sort((x, y) => x - y); return (b[1] + b[2]) / 2; };
    const fb = med(ks.map(k => v[k].fill)), rb = med(ks.map(k => v[k].ring));
    const score = {};
    for (const k of ks) score[k] = Math.max(v[k].fill - fb, (v[k].ring - rb) * 1.6);
    const mx = Math.max(...Object.values(score));
    if (mx < MIN_MARK) return '';
    return ks.filter(k => score[k] >= Math.max(MIN_MARK, 0.5 * mx)).join('+');
  }
  const MIN_MARK = 0.07;

  const combos = ks => {   // corner subsets to try: all found corners first, then each set of 3, then each pair
    const out = [ks];
    if (ks.length === 4) for (let i = 0; i < 4; i++) out.push(ks.filter((_, j) => j !== i));
    if (ks.length >= 3) for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) out.push([ks[i], ks[j]]);
    return out;
  };
  async function render(pdfPage) {
    const vp = pdfPage.getViewport({ scale: S });
    const scan = document.createElement('canvas'); scan.width = Math.round(vp.width); scan.height = Math.round(vp.height);
    await pdfPage.render({ canvasContext: scan.getContext('2d', { willReadFrequently: true }), viewport: vp }).promise;
    return scan;
  }
  function result(scan, M, key, page, h, n) {
    const canvas = warp(scan, M, key), raw = grayOf(canvas);
    return { page, flipped: !!h.flipped, canvas, G: smooth(raw, 1), corners: n, M: M.map(v => +v.toFixed(6)) };
  }
  // Render + align one PDF page. Returns {page, flipped, canvas, G, M} or {error, reason}.
  // opt.page: the worksheet page, chosen by hand. opt.found: corner points clicked by hand (scan pixels).
  async function processPage(pdfPage, key, opt = {}) {
    const scan = await render(pdfPage);
    if (opt.Ms?.length) {   // use the alignment of nearby pages from the same scan (same side of the sheet)
      let best = null;
      for (const M of opt.Ms) { const sc = tickMatch(smooth(grayOf(warp(scan, M, key))), key, opt.page); if (!best || sc > best.sc) best = { sc, M }; }
      return { ...result(scan, best.M, key, opt.page, { flipped: best.M[0] < 0 }, 0), borrowed: true };
    }
    const found = opt.found || findBrackets(smooth(grayOf(scan)), key, S);
    let reason = Object.keys(found).length < 2 ? 'corners' : 'id', other = null, best = null;
    for (const h of HYP) {
      if (opt.page && (opt.page % 2 === 1) !== (h.side === 'front')) continue;
      const all = Object.keys(h.map).filter(k => found[k]);
      if (all.length < 2) continue;
      const exp = expected(key, h.side);
      for (const ks of combos(all)) {
        const src = ks.map(k => found[k]), dst = ks.map(k => exp[h.map[k]]);
        const M = ks.length >= 3 ? solveAffine(src.slice(0, 3), dst.slice(0, 3)) : solveSimilarity(src, dst);
        if (!M || Math.abs(Math.hypot(M[0], M[1]) - 1) > 0.15) continue;   // a scan is never far from actual size
        const CG = smooth(grayOf(warp(scan, M, key)));
        if (opt.page) {   // fixed by hand: keep the alignment whose ID row fits best
          const sc = tickMatch(CG, key, opt.page);
          // prefer alignments that use more corner marks, then the best-fitting ID row
          if (!best || ks.length * 100 + sc > best.n * 100 + best.sc) best = { sc, M, h, n: ks.length };
          continue;
        }
        const id = readTicks(CG, key);
        if (!id) continue;
        if (id.code !== key.code) { other = id.code; reason = 'other'; continue; }
        if (id.page < 1 || id.page > key.pageCount) { reason = 'range'; other = id.page; continue; }
        if ((id.page % 2 === 1) !== (h.side === 'front')) continue;
        return result(scan, M, key, id.page, h, ks.length);
      }
    }
    if (opt.page && best && (best.sc >= 10 || best.n >= 3 || opt.found)) return result(scan, best.M, key, opt.page, best.h, best.n);
    const msg = {
      corners: 'Could not find the corner marks (a corner may be cut off, folded, or covered)',
      id: 'Found the corners but could not read the page-ID marks at the bottom right',
      other: `This page belongs to a different assignment (code ${other}; the loaded key is code ${key.code}). Check that the right key is loaded`,
      range: `This page says it is page ${other}, but this assignment has ${key.pageCount} pages`,
    }[reason];
    return { error: msg, reason };
  }
  // a page drawn for clicking: returns the canvas at scan scale
  async function pageImage(pdfPage) { return render(pdfPage); }

  // Calibration: find the solid square dots printed on a blank sheet. Returns centres in points from the top-left.
  async function findDots(pdfPage) {
    const vp = pdfPage.getViewport({ scale: S });
    const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    await pdfPage.render({ canvasContext: c.getContext('2d', { willReadFrequently: true }), viewport: vp }).promise;
    const G = grayOf(c), L = levels(G), thr = L.bg - 0.45 * (L.bg - L.dark), seen = new Uint8Array(G.w * G.h), dots = [];
    const side = 8 * S;   // dots are 8 pt squares
    for (let y = 0; y < G.h; y += 2) for (let x = 0; x < G.w; x += 2) {
      const i0 = y * G.w + x; if (seen[i0] || G.g[i0] >= thr) continue;
      const st = [x, y]; seen[i0] = 1; let n = 0, sx = 0, sy = 0, minx = x, maxx = x, miny = y, maxy = y;
      while (st.length) {
        const cy = st.pop(), cx = st.pop(); n++; sx += cx; sy += cy;
        if (cx < minx) minx = cx; if (cx > maxx) maxx = cx; if (cy < miny) miny = cy; if (cy > maxy) maxy = cy;
        for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
          if (nx < 0 || ny < 0 || nx >= G.w || ny >= G.h) continue; const j = ny * G.w + nx;
          if (seen[j] || G.g[j] >= thr) continue; seen[j] = 1; st.push(nx, ny);
        }
      }
      const bw = maxx - minx + 1, bh = maxy - miny + 1;
      if (bw > 0.6 * side && bw < 1.6 * side && bh > 0.6 * side && bh < 1.6 * side && n > 0.6 * bw * bh) dots.push([sx / n / S, sy / n / S]);
    }
    return dots;
  }

  // share of dark pixels in a box (to skip blank lines before handwriting reading)
  function inkIn(G, key, box) {
    const H = key.pageSize[1], [x0, y0, x1, y1] = box, L = levels(G), thr = L.bg - 0.45 * (L.bg - L.dark);
    let n = 0, d = 0;
    for (let y = Math.round((H - y1) * S); y < (H - y0) * S; y++) for (let x = Math.round(x0 * S); x < x1 * S; x++) {
      if (x < 0 || y < 0 || x >= G.w || y >= G.h) continue; n++; if (G.g[y * G.w + x] < thr) d++;
    }
    return n ? d / n : 0;
  }

  // Prepare handwriting for the reader. `core` is where the answer belongs; we look a little beyond it
  // (writing often spills over box edges), erase ruled lines and box edges, keep only pen strokes whose
  // centre sits in the core, trim to them and stretch the contrast. Returns { ink, url }.
  function prep(G, key, core, grow = { t: 6, b: 9, l: 0, r: 0 }, pad = 8) {
    const H = key.pageSize[1], [cx0, cy0, cx1, cy1] = core;
    const X0 = Math.max(0, Math.round((cx0 - grow.l) * S)), Y0 = Math.max(0, Math.round((H - cy1 - grow.t) * S));
    const X1 = Math.min(G.w, Math.round((cx1 + grow.r) * S)), Y1 = Math.min(G.h, Math.round((H - cy0 + grow.b) * S));
    const w = X1 - X0, h = Y1 - Y0; if (w < 8 || h < 8) return { ink: false };
    const px = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = G.g[(Y0 + y) * G.w + X0 + x];
    const sorted = Array.from(px).sort((a, b) => a - b), bg = sorted[Math.floor(sorted.length * 0.85)], cut = bg - 40;
    const ink = new Uint8Array(w * h); for (let i = 0; i < ink.length; i++) ink[i] = px[i] < cut ? 1 : 0;
    const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && ink[y * w + x];
    // erase long thin horizontal / vertical runs (ruled lines, box edges) but keep strokes that cross them
    const erase = new Uint8Array(w * h), minH = Math.max(40, 0.3 * w), minV = Math.max(20, 0.6 * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w;) { if (!ink[y * w + x]) { x++; continue; } let e = x; while (e < w && ink[y * w + e]) e++;
      if (e - x >= minH) for (let k = x; k < e; k++) if (!(at(k, y - 3) || at(k, y + 3))) erase[y * w + k] = 1; x = e; }
    for (let x = 0; x < w; x++) for (let y = 0; y < h;) { if (!ink[y * w + x]) { y++; continue; } let e = y; while (e < h && ink[e * w + x]) e++;
      if (e - y >= minV) for (let k = y; k < e; k++) if (!(at(x - 3, k) || at(x + 3, k))) erase[k * w + x] = 1; y = e; }
    for (let i = 0; i < ink.length; i++) if (erase[i]) ink[i] = 0;
    // pen strokes whose centre lies inside the core
    const kx0 = (cx0 * S) - X0, kx1 = (cx1 * S) - X0, ky0 = (H - cy1) * S - Y0, ky1 = (H - cy0) * S - Y0;
    const lab = new Int32Array(w * h), keep = new Uint8Array(w * h); let n = 0, bx0 = w, bx1 = -1, by0 = h, by1 = -1, id = 0;
    for (let s0 = 0; s0 < ink.length; s0++) {
      if (!ink[s0] || lab[s0]) continue; id++; const st = [s0], mem = []; lab[s0] = id; let sx = 0, sy = 0;
      while (st.length) { const i = st.pop(), x = i % w, y = (i - x) / w; mem.push(i); sx += x; sy += y;
        for (const j of [i - 1, i + 1, i - w, i + w]) { if (j < 0 || j >= ink.length || lab[j] || !ink[j]) continue; if ((j === i - 1 && x === 0) || (j === i + 1 && x === w - 1)) continue; lab[j] = id; st.push(j); } }
      const mx = sx / mem.length, my = sy / mem.length;
      let ax0 = w, ax1 = 0, ay0 = h, ay1 = 0; for (const i of mem) { const x = i % w, y = (i - x) / w; if (x < ax0) ax0 = x; if (x > ax1) ax1 = x; if (y < ay0) ay0 = y; if (y > ay1) ay1 = y; }
      const flat = ay1 - ay0 <= 3 && ax1 - ax0 >= 6, edge = ax1 - ax0 <= 4 && ay1 - ay0 >= 0.5 * (ky1 - ky0) && (mx < kx0 + 6 || mx > kx1 - 6);   // leftover bits of lines and box sides
      if (mem.length < 6 || flat || edge || mx < kx0 || mx > kx1 || my < ky0 || my > ky1) continue;
      for (const i of mem) { keep[i] = 1; const x = i % w, y = (i - x) / w; n++; if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
    }
    if (n < Math.max(25, 0.0015 * (kx1 - kx0) * (ky1 - ky0))) return { ink: false };
    const darks = []; for (let i = 0; i < keep.length; i++) if (keep[i]) darks.push(px[i]);
    darks.sort((a, b) => a - b); const dk = darks[Math.floor(darks.length * 0.05)], span = Math.max(20, bg - dk);
    const cw = bx1 - bx0 + 1 + 2 * pad, ch = by1 - by0 + 1 + 2 * pad, c = document.createElement('canvas');
    c.width = cw; c.height = ch; const ctx = c.getContext('2d'), im = ctx.createImageData(cw, ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const sx = bx0 + x - pad, sy = by0 + y - pad, i = sy * w + sx; let v = 255;
      if (sx >= 0 && sy >= 0 && sx < w && sy < h && keep[i]) v = Math.max(0, Math.min(255, Math.round(255 * (px[i] - dk) / span)));
      const j = (y * cw + x) * 4; im.data[j] = im.data[j + 1] = im.data[j + 2] = v; im.data[j + 3] = 255;
    }
    ctx.putImageData(im, 0, 0);
    return { ink: true, url: c.toDataURL('image/png') };
  }

  return { processPage, pageImage, crop, readBubbles, bubbleValues, findDots, inkIn, prep, DPI, S };
})();
