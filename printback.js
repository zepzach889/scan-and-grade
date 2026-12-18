/* Phase 2: print-back files, marked digital copies, and copier calibration.
   Coordinates: "canonical" = points on the worksheet as designed (y down from the top);
   "paper" = points on the scanned sheet; "print" = where to tell the copier to print. */
const PrintBack = (() => {
  const { PDFDocument, StandardFonts, rgb } = PDFLib;
  const BLUE = [0.08, 0.32, 0.78];   // retake note color
  const S = Vision.S, IN = 72;

  const inv = ([a, b, c, d, e, f]) => { const det = a * d - b * c; return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]; };
  const ap = ([a, b, c, d, e, f], x, y) => [a * x + c * y + e, b * x + d * y + f];
  const hex = h => { const n = parseInt(h.slice(1), 16); return rgb((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); };
  const safe = s => String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

  // canonical point -> paper point for one scanned page (M maps scan px -> canonical px)
  const toPaper = (Minv, x, y) => { const [px, py] = ap(Minv, x * S, y * S); return [px / S, py / S]; };

  /* ---------- layout: what to draw on one worksheet page, in canonical points ---------- */
  function wrap(font, text, size, width) {
    const lines = []; let line = '';
    for (const w of safe(text).split(' ')) {
      const t = line ? line + ' ' + w : w;
      if (font.widthOfTextAtSize(t, size) > width && line) { lines.push(line); line = w; } else line = t;
    }
    if (line) lines.push(line);
    return lines;
  }
  function layoutPage(key, page, data, font, bold) {
    const H = key.pageSize[1], W = key.pageSize[0], [lx0, lx1] = key.teacherLane, lc = (lx0 + lx1) / 2, laneW = lx1 - lx0 - 6, items = [];
    const qs = key.questions.filter(q => q.page === page);
    // blanks that share a printed line get one compact row of numbered marks ("7 ✓  8 ✗") instead of full marks
    const rows = {};
    qs.forEach(q => { const k = Math.round((H - q.box[3]) / 4); (rows[k] = rows[k] || []).push(q); });
    const tops = Object.values(rows).map(r => H - r[0].box[3]).sort((a, b) => a - b);
    const nextTop = y => tops.find(t => t > y + 1) ?? H - 0.95 * IN;
    // the key at the bottom of the page: what each code means, and custom comments too long for the margin
    const keyCodes = new Map(), keyStars = [];
    const lineSet = list => { const out = [];
      for (const [txt, b] of list) {
        // the correct answer stays on one line: shrink it to fit the lane (down to 4.5 pt) before wrapping
        const w = b ? bold.widthOfTextAtSize(safe(txt), 6.5) : 0;
        if (b && w > laneW && 6.5 * laneW / w >= 4.5) { out.push([safe(txt), true, 6.5 * laneW / w]); continue; }
        for (const l of wrap(b ? bold : font, txt, b ? 6.5 : 6, laneW)) out.push([l, b, b ? 6.5 : 6]);
      }
      return out; };
    // answer + comment codes + custom comments under a mark, cut off before the next question's mark
    // entries: [text, bold] or { own, n, prefix } for a custom comment (becomes * + key entry if it does not fit)
    const notes = (qTop, y, list) => {
      const room = Math.max(1, Math.floor((nextTop(qTop) - y - 2) / 7));
      let out = lineSet(list.map(e => Array.isArray(e) ? e : [e.prefix + e.own, false]));
      if (out.length > room) {
        out = lineSet(list.map(e => Array.isArray(e) ? e : [e.prefix + '*', false]));
        list.forEach(e => { if (!Array.isArray(e)) keyStars.push([e.n, e.own]); });
      }
      if (out.length > room) {   // still too much: end with "..." (the slips and report have the full text)
        const keep = out.slice(0, room), last = keep[room - 1];
        let t = last[0]; const f = last[1] ? bold : font;
        while (t.length > 1 && f.widthOfTextAtSize(t + '...', last[2]) > laneW) t = t.slice(0, -1);
        keep[room - 1] = [t.trimEnd() + '...', last[1], last[2]]; out = keep;
      }
      if (out.length) items.push({ k: 'lines', x: lx0 + 3, y, lines: out });
    };
    const commentEntries = (m, n, prefix) => {
      const codes = m.comments.filter(c => c.code), own = m.comments.filter(c => !c.code), list = [];
      codes.forEach(c => keyCodes.set(c.code, c.text));
      if (codes.length) list.push([prefix + codes.map(c => c.code).join(' '), false]);
      own.forEach(c => list.push({ own: c.text, n, prefix }));
      return list;
    };
    for (const r of Object.values(rows)) if (r.length > 1) {
      const sorted = r.sort((a, b) => a.box[0] - b.box[0]);
      const list = sorted.map(q => data.marks[q.n] && { n: q.n, lvl: data.marks[q.n].lvl }).filter(Boolean);
      if (!list.length) continue;
      const y = H - r[0].box[3] + 8;
      items.push({ k: 'multi', x: lx0 + 3, y, list });
      const extra = [];
      sorted.forEach(q => { const m = data.marks[q.n]; if (!m) return;
        if (m.ans) extra.push([q.n + ': Ans: ' + m.ans, true]);
        extra.push(...commentEntries(m, q.n, q.n + ': ')); });
      notes(H - r[0].box[3], y + Math.ceil(list.length / 2) * 9 + 1, extra);
    }
    const shared = new Set(Object.values(rows).filter(r => r.length > 1).flat().map(q => q.n));
    qs.filter(q => !shared.has(q.n)).forEach(q => {
      const m = data.marks[q.n]; if (!m) return;
      const top = H - q.box[3];
      items.push({ k: 'mark', lvl: m.lvl, x: lc - 9, y: top + 8, pts: m.ptsText });
      notes(top, top + 21, [...(m.ans ? [['Ans: ' + m.ans, true]] : []), ...commentEntries(m, q.n, '')]);
    });
    if (keyCodes.size || keyStars.length) {
      // up to 3 lines in the bottom margin, between the last question and the footer, clear of the corner brackets
      const x0 = 0.72 * IN, maxW = W - 1.44 * IN, parts = [...[...keyCodes].sort((a, b) => a[0].localeCompare(b[0])).map(([c, t]) => c + ' = ' + t), ...keyStars.map(([n, t]) => '* ' + n + ' = ' + t)];
      let lines = wrap(font, 'Comments:  ' + parts.join('     '), 6, maxW);
      if (lines.length > 3) { lines = lines.slice(0, 3); let t = lines[2]; while (t.length > 1 && font.widthOfTextAtSize(t + '...', 6) > maxW) t = t.slice(0, -1); lines[2] = t.trimEnd() + '...'; }
      items.push({ k: 'lines', x: x0, y: H - 0.95 * IN + 8, lines: lines.map(l => [l, false, 6]) });
    }
    if (page === key.gradeBox.page && data.score) {
      const [gx0, gy0, gx1] = key.gradeBox.box, base = H - (gy0 + 13);
      items.push({ k: 'text', s: data.score, x: gx0 + 0.6 * IN, y: base, size: 13, bold: true, align: 'right' });
      items.push({ k: 'text', s: data.letter, x: gx1 - 0.24 * IN, y: base, size: 14, bold: true, align: 'center' });
      // retake note (tests, 12 pt blue) or earned score (raised to 50%) on one line above the Grade box,
      // with about 0.15" of clearance so copier drift cannot push it onto the box
      if (data.above) items.push({ k: 'text', s: safe(data.above.s), x: gx1, y: H - key.gradeBox.box[3] - 13, size: data.above.bold ? 12 : 7.5, bold: data.above.bold, align: 'right', color: data.above.bold ? BLUE : null });
    }
    // overall note: one line across the top margin of the name page, clear of the staple corner and the Grade box
    if (data.note && key.nameBox && page === key.nameBox.page) {
      const x0 = 1.4 * IN, x1 = key.gradeBox.box[0] - 0.15 * IN, y = H - key.nameBox.box[3] - 2, s = safe(data.note);
      const size = Math.max(6.5, Math.min(10, 10 * (x1 - x0) / Math.max(1, bold.widthOfTextAtSize(s, 10))));
      items.push({ k: 'text', s, x: x0, y, size, bold: true, align: 'left' });
    }
    if (data.tag) items.push({ k: 'text', s: safe(data.tag), x: lc, y: H - 1.0 * IN, size: 5.5, bold: false, align: 'center', faint: true });
    return items;
  }

  /* ---------- draw items through a backend; place(x,y) maps canonical -> output points (y down) ---------- */
  function drawItems(items, place, B) {
    for (const it of items) {
      const [x, y] = place(it.x, it.y);
      if (it.k === 'mark') {
        if (it.lvl === 1) { B.line(x - 5, y, x - 2, y + 3.5, 1.6); B.line(x - 2, y + 3.5, x + 5, y - 5, 1.6); }
        else if (it.lvl === 0) { B.line(x - 4, y - 4, x + 4, y + 4, 1.6); B.line(x - 4, y + 4, x + 4, y - 4, 1.6); }
        else B.text('½', x, y + 4, 12, true, 'center');
        B.text(it.pts, x + 9, y + 3, 8, true, 'left');
      } else if (it.k === 'multi') {
        it.list.forEach((m, j) => {
          const cx = x + (j % 2) * 22, cy = y + Math.floor(j / 2) * 9;
          B.text(String(m.n), cx, cy + 3, 6.5, true, 'left');
          const sx = cx + 12;
          if (m.lvl === 1) { B.line(sx - 3, cy, sx - 1, cy + 2.5, 1.2); B.line(sx - 1, cy + 2.5, sx + 3.5, cy - 3.5, 1.2); }
          else if (m.lvl === 0) { B.line(sx - 3, cy - 3, sx + 3, cy + 3, 1.2); B.line(sx - 3, cy + 3, sx + 3, cy - 3, 1.2); }
          else B.text('½', sx, cy + 3, 8, true, 'center');
        });
      } else if (it.k === 'lines') it.lines.forEach(([l, b, size], i) => B.text(l, x, y + i * 7, size, b, 'left'));
      else B.text(it.s, x, y, it.size, it.bold, it.align, it.faint, it.color);
    }
  }
  function pdfBackend(page, font, bold, color, H) {
    return {
      line: (x1, y1, x2, y2, w) => page.drawLine({ start: { x: x1, y: H - y1 }, end: { x: x2, y: H - y2 }, thickness: w, color, lineCap: 1 }),
      text: (s, x, y, size, isBold, align, faint, own) => {
        const f = isBold ? bold : font, w = f.widthOfTextAtSize(s, size);
        const dx = align === 'right' ? -w : align === 'center' ? -w / 2 : 0;
        page.drawText(s, { x: x + dx, y: H - y, size, font: f, color: own ? rgb(...own) : color, opacity: faint ? 0.7 : 1 });
      },
    };
  }
  function canvasBackend(ctx, scale, color) {
    return {
      line: (x1, y1, x2, y2, w) => { ctx.strokeStyle = color; ctx.lineWidth = w * scale; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(x1 * scale, y1 * scale); ctx.lineTo(x2 * scale, y2 * scale); ctx.stroke(); },
      text: (s, x, y, size, isBold, align, faint, own) => { ctx.fillStyle = own ? `rgb(${own.map(v => Math.round(v * 255)).join(',')})` : color; ctx.font = `${isBold ? 'bold ' : ''}${size * scale}px Helvetica, Arial, sans-serif`; ctx.textAlign = align; ctx.fillText(s, x * scale, y * scale); },
    };
  }

  async function fonts(doc) { return [await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold)]; }

  /* ---------- print-back passes ----------
     sheets: [{ front: entry|null, back: entry|null }] in stack order; entry = { M, page, data } */
  // rotate: the stack goes through turned around (180°), e.g. so hole-punched edges go in last.
  // The copier's correction is measured in the copier's own frame, so it is applied in that frame, then the page is turned.
  async function buildPass(key, sheets, side, calib, color, rotate = false) {
    const doc = await PDFDocument.create(), [font, bold] = await fonts(doc), [W, H] = key.pageSize;
    const Cinv = inv(calib[side]), col = hex(color);
    const list = side === 'front' ? sheets : sheets.slice().reverse();
    for (const sh of list) {
      const page = doc.addPage([W, H]), e = sh[side];
      if (!e) continue;   // blank page keeps the stack in step
      const Minv = inv(e.M);
      const place = rotate
        ? (x, y) => { const [px, py] = toPaper(Minv, x, y), [dx, dy] = ap(Cinv, W - px, H - py); return [W - dx, H - dy]; }
        : (x, y) => { const [px, py] = toPaper(Minv, x, y); return ap(Cinv, px, py); };
      drawItems(layoutPage(key, e.page, e.data, font, bold), place, pdfBackend(page, font, bold, col, H));
    }
    if (!rotate) return doc.save();
    const out = await PDFDocument.create(), pages = await out.embedPdf(await doc.save(), doc.getPageIndices());
    for (const ep of pages) out.addPage([W, H]).drawPage(ep, { x: W, y: H, width: W, height: H, rotate: PDFLib.degrees(180) });
    return out.save();
  }
  // how many 7 pt lines fit in the margin under question n's mark (null for blanks that share a line)
  function laneRoom(key, n) {
    const H = key.pageSize[1], q = key.questions.find(x => x.n === n); if (!q) return null;
    const rows = {}; key.questions.filter(x => x.page === q.page).forEach(x => { const k = Math.round((H - x.box[3]) / 4); (rows[k] = rows[k] || []).push(x); });
    if (rows[Math.round((H - q.box[3]) / 4)].length > 1) return null;
    const tops = Object.values(rows).map(r => H - r[0].box[3]).sort((a, b) => a - b), top = H - q.box[3];
    const next = tops.find(t => t > top + 1) ?? H - 0.95 * IN;
    return Math.max(1, Math.floor((next - top - 21 - 2) / 7));
  }

  /* one 2-sided job: each sheet's two pages back to back (order chosen by the caller) */
  async function buildDuplex(key, sheets, calib, color, backFirst) {
    const doc = await PDFDocument.create(), [font, bold] = await fonts(doc), [W, H] = key.pageSize, col = hex(color);
    for (const sh of sheets) for (const side of backFirst ? ['back', 'front'] : ['front', 'back']) {
      const page = doc.addPage([W, H]), e = sh[side]; if (!e) continue;   // blank page keeps the sheets in step
      const Minv = inv(e.M), Cinv = inv(calib[side]);
      const place = (x, y) => { const [px, py] = toPaper(Minv, x, y); return ap(Cinv, px, py); };
      drawItems(layoutPage(key, e.page, e.data, font, bold), place, pdfBackend(page, font, bold, col, H));
    }
    return doc.save();
  }

  /* ---------- marked digital copy of one student's paper ---------- */
  async function digitalCopy(key, pdf, entries, color, title) {
    const doc = await PDFDocument.create(), [font, bold] = await fonts(doc); doc.setTitle(safe(title));
    for (const e of entries) {
      const pg = await pdf.getPage(e.pdfIndex), vp = pg.getViewport({ scale: 100 / 72 });
      const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const jpg = await doc.embedJpg(await (await fetch(c.toDataURL('image/jpeg', 0.8))).arrayBuffer());
      const W = vp.width * 72 / 100, H = vp.height * 72 / 100, page = doc.addPage([W, H]), flip = e.M[0] < 0;
      // a sheet that went through the scanner upside down is turned right side up in the copy
      if (flip) page.drawImage(jpg, { x: W, y: H, width: W, height: H, rotate: PDFLib.degrees(180) });
      else page.drawImage(jpg, { x: 0, y: 0, width: W, height: H });
      const Minv = inv(e.M), place = (x, y) => { const [px, py] = toPaper(Minv, x, y); return flip ? [W - px, H - py] : [px, py]; };
      drawItems(layoutPage(key, e.page, e.data, font, bold), place, pdfBackend(page, font, bold, hex(color), H));
    }
    return doc.save();
  }

  /* ---------- on-screen preview: scan page with marks ---------- */
  async function preview(key, pdf, e, color, canvas) {
    const pg = await pdf.getPage(e.pdfIndex), vp = pg.getViewport({ scale: 1.25 });
    canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d'), flip = e.M[0] < 0, W = vp.width / 1.25, H = vp.height / 1.25;
    if (flip) ctx.setTransform(-1, 0, 0, -1, canvas.width, canvas.height);
    await pg.render({ canvasContext: ctx, viewport: vp }).promise; ctx.setTransform(1, 0, 0, 1, 0, 0);
    const tmp = await PDFDocument.create(), [font, bold] = await fonts(tmp), Minv = inv(e.M);
    const place = (x, y) => { const [px, py] = toPaper(Minv, x, y); return flip ? [W - px, H - py] : [px, py]; };
    drawItems(layoutPage(key, e.page, e.data, font, bold), place, canvasBackend(ctx, 1.25, color));
  }

  /* ---------- calibration ---------- */
  const GRID = []; for (const y of [1.2, 5.5, 9.8]) for (const x of [1.0, 4.25, 7.5]) GRID.push([x * IN, y * IN]);
  const MARK = { front: [2.3 * IN, 1.2 * IN], back: [6.2 * IN, 1.2 * IN] };
  async function calibrationSheet(order = ['front', 'back'], duplex = false) {
    const doc = await PDFDocument.create(), [font, bold] = await fonts(doc), W = 612, H = 792, k = rgb(0, 0, 0);
    for (const side of order) {
      const p = doc.addPage([W, H]);
      for (const [x, y] of GRID.concat([MARK[side]])) p.drawRectangle({ x: x - 4, y: H - y - 4, width: 8, height: 8, color: k });
      const t = duplex ? `CALIBRATION  -  2-SIDED  -  ${side.toUpperCase()} SIDE` : side === 'front' ? 'CALIBRATION  -  PASS 1 (FRONT)' : 'CALIBRATION  -  PASS 2 (BACK)';
      p.drawText(t, { x: W / 2 - bold.widthOfTextAtSize(t, 16) / 2, y: H / 2 + 60, size: 16, font: bold, color: k });
      const sub = duplex ? 'Print both pages as one 2-sided job, the same way you print back onto worksheets.' : 'Print this page the same way you print back onto worksheets.';
      p.drawText(sub, { x: W / 2 - font.widthOfTextAtSize(sub, 10) / 2, y: H / 2 + 42, size: 10, font, color: k });
    }
    return doc.save();
  }
  function fit(pairs) {   // least-squares affine intended -> seen
    const solve = (rows, b) => {   // normal equations for 3 unknowns
      const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], v = [0, 0, 0];
      rows.forEach((r, i) => { for (let j = 0; j < 3; j++) { v[j] += r[j] * b[i]; for (let k = 0; k < 3; k++) A[j][k] += r[j] * r[k]; } });
      const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      const D = det(A); return [0, 1, 2].map(c => det(A.map((row, i) => row.map((x, j) => j === c ? v[i] : x))) / D);
    };
    const rows = pairs.map(([[x, y]]) => [x, y, 1]);
    const [a, c, e] = solve(rows, pairs.map(p => p[1][0])), [b, d, f] = solve(rows, pairs.map(p => p[1][1]));
    return [a, b, c, d, e, f];
  }
  async function measureCalibration(pdf) {
    const out = {}, notes = [];
    for (let i = 1; i <= Math.min(pdf.numPages, 4); i++) {
      const dots = await Vision.findDots(await pdf.getPage(i));
      if (dots.length < 7) continue;
      const near = (p, r) => dots.filter(d => Math.hypot(d[0] - p[0], d[1] - p[1]) < r).sort((a, b) => Math.hypot(a[0] - p[0], a[1] - p[1]) - Math.hypot(b[0] - p[0], b[1] - p[1]))[0];
      const side = near(MARK.front, 0.6 * IN) ? 'front' : near(MARK.back, 0.6 * IN) ? 'back' : null;
      if (!side || out[side]) continue;
      const pairs = GRID.concat([MARK[side]]).map(p => [p, near(p, 0.6 * IN)]).filter(p => p[1]);
      if (pairs.length < 7) continue;
      const C = fit(pairs), err = pairs.map(([p, s]) => { const q = ap(C, ...p); return Math.hypot(q[0] - s[0], q[1] - s[1]); });
      out[side] = C.map(v => +v.toFixed(5));
      const off = Math.max(...pairs.map(([p]) => { const q = ap(C, ...p); return Math.hypot(q[0] - p[0], q[1] - p[1]); }));
      notes.push(`${side === 'front' ? 'Fronts' : 'Backs'}: uncorrected, marks would land up to ${(off / IN).toFixed(2)}" off; after correction, within ${(Math.max(...err) / IN).toFixed(3)}".`);
    }
    return { calib: out, notes };
  }

  return { buildPass, laneRoom, buildDuplex, digitalCopy, preview, calibrationSheet, measureCalibration, safe, wrap, fonts };
})();
