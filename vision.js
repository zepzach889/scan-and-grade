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

  function readTicks(G, key) {
    const t = key.ticks, H = key.pageSize[1], L = levels(G), vals = [];
    for (let i = 0; i < 13; i++) vals.push(darknessAt(G, L.bg, (t.x0 + i * t.step + t.w / 2) * S, (H - t.y - t.h / 2) * S, 1.8));
    const mx = Math.max(...vals), mn = Math.min(...vals);
    if (mx - mn < 0.08) return null;
    const bits = vals.map(v => v > (mx + mn) / 2 ? 1 : 0);
    if (!(bits[0] && bits[1] && bits[12])) return null;
    const page = bits[2] * 8 + bits[3] * 4 + bits[4] * 2 + bits[5];
    const code = bits.slice(6, 12).reduce((a, b) => a * 2 + b, 0);
    return { page, code };
  }

  function crop(canvas, key, box, pad = 6) {
    const H = key.pageSize[1], [x0, y0, x1, y1] = box;
    const X = Math.max(0, x0 * S - pad), Y = Math.max(0, (H - y1) * S - pad);
    const w = Math.min(canvas.width - X, (x1 - x0) * S + 2 * pad), h = Math.min(canvas.height - Y, (y1 - y0) * S + 2 * pad);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(canvas, X, Y, w, h, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.82);
  }

  function readBubbles(G, key, q) {
    const H = key.pageSize[1], L = levels(G), v = {};
    for (const [letter, [cx, cy, r]] of Object.entries(q.bubbles)) v[letter] = darknessAt(G, L.bg, cx * S, (H - cy) * S, r * S * 0.55);
    const mx = Math.max(...Object.values(v)), thr = Math.max(0.3, 0.55 * mx);
    return Object.keys(v).filter(k => v[k] >= thr).join('+');
  }

  // Render + align one PDF page. Returns {page, flipped, canvas} or {error}
  async function processPage(pdfPage, key) {
    const vp = pdfPage.getViewport({ scale: S });
    const scan = document.createElement('canvas'); scan.width = Math.round(vp.width); scan.height = Math.round(vp.height);
    await pdfPage.render({ canvasContext: scan.getContext('2d', { willReadFrequently: true }), viewport: vp }).promise;
    const G = grayOf(scan), found = findBrackets(G, key, S);
    for (const h of HYP) {
      const ks = Object.keys(h.map).filter(k => found[k]);
      if (ks.length < 2) continue;
      const exp = expected(key, h.side);
      const src = ks.map(k => found[k]), dst = ks.map(k => exp[h.map[k]]);
      const M = ks.length >= 3 ? solveAffine(src.slice(0, 3), dst.slice(0, 3)) : solveSimilarity(src, dst);
      if (!M) continue;
      const canvas = warp(scan, M, key), CG = grayOf(canvas), id = readTicks(CG, key);
      if (!id || id.code !== key.code || id.page < 1 || id.page > key.pageCount) continue;
      if ((id.page % 2 === 1) !== (h.side === 'front')) continue;
      return { page: id.page, flipped: !!h.flipped, canvas, G: CG, corners: ks.length };
    }
    return { error: Object.keys(found).length < 2 ? 'Could not find the corner marks' : 'Could not read the page ID' };
  }

  return { processPage, crop, readBubbles, DPI };
})();
