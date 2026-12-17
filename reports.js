/* 3.6: printable class report and cut-apart grade slips (PDF). Built on this computer; nothing is sent anywhere.
   The app passes plain data in; this file only lays it out. */
const Reports = (() => {
  const { PDFDocument, rgb } = PDFLib;
  const IN = 72, INK = rgb(0.13, 0.13, 0.13), SOFT = rgb(0.45, 0.45, 0.45), RULE = rgb(0.78, 0.78, 0.78), SHADE = rgb(0.95, 0.95, 0.95);
  const BAD = rgb(0.72, 0.2, 0.16), OK = rgb(0.13, 0.45, 0.25);
  const safe = s => PrintBack.safe(s);

  function txt(pg, f, s, x, y, size, color = INK, align = 'left') {
    s = safe(s); const w = f.widthOfTextAtSize(s, size);
    pg.drawText(s, { x: align === 'right' ? x - w : align === 'center' ? x - w / 2 : x, y, size, font: f, color });
  }
  const fit = (f, s, size, w) => {   // shorten to fit, ending in "..."
    s = safe(s); if (f.widthOfTextAtSize(s, size) <= w) return s;
    while (s.length > 1 && f.widthOfTextAtSize(s + '...', size) > w) s = s.slice(0, -1);
    return s.trimEnd() + '...';
  };
  function mark(pg, lvl, x, y, s = 1) {   // ✓ ½ ✗ drawn as lines (the PDF fonts have no check mark)
    const L = (x1, y1, x2, y2, c) => pg.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 1.1 * s, color: c, lineCap: 1 });
    if (lvl === 1) { L(x - 3 * s, y, x - 1 * s, y - 2.5 * s, OK); L(x - 1 * s, y - 2.5 * s, x + 3.5 * s, y + 3 * s, OK); }
    else if (lvl === 0) { L(x - 2.8 * s, y - 2.8 * s, x + 2.8 * s, y + 2.8 * s, BAD); L(x - 2.8 * s, y + 2.8 * s, x + 2.8 * s, y - 2.8 * s, BAD); }
  }

  /* ---------- class report: landscape, one or more periods ----------
     data: { title, date, sortLabel, questions: [n], total, periods: [{ name, rows: [row], classPct: [pct|null] }] }
     row: { name, missing, pts, pc, letter, marks: [lvl|null], missed: [n], half: [n], pending, note } */
  async function classReport(data) {
    const doc = await PDFDocument.create(), [font, bold] = await PrintBack.fonts(doc);
    doc.setTitle(safe(data.title + ' - class report'));
    const W = 11 * IN, H = 8.5 * IN, M = 0.5 * IN, nQ = data.questions.length;
    const nameW = 1.7 * IN, numW = 1.55 * IN, gx0 = M + nameW + numW, gridW = W - M - gx0, cw = Math.min(22, gridW / Math.max(1, nQ));
    let pg, y, pageNo = 0;
    const header = (per, cont) => {
      pg = doc.addPage([W, H]); pageNo++; y = H - M;
      txt(pg, bold, data.title, M, y - 12, 14);
      txt(pg, font, `${per.name}${cont ? ' (continued)' : ''}  ·  ${data.sortLabel}  ·  ${data.date}`, M, y - 27, 9.5, SOFT);
      txt(pg, font, `Page ${pageNo}`, W - M, y - 12, 8.5, SOFT, 'right');
      y -= 46;
      pg.drawRectangle({ x: M, y: y - 4, width: W - 2 * M, height: 15, color: SHADE });
      txt(pg, bold, 'Student', M + 3, y, 8); txt(pg, bold, 'Points', M + nameW + 0.62 * IN, y, 8, INK, 'right');
      txt(pg, bold, '%', M + nameW + 1.05 * IN, y, 8, INK, 'right'); txt(pg, bold, 'Grade', M + nameW + 1.12 * IN, y, 8);
      const step = cw < 9 ? 2 : 1;
      data.questions.forEach((n, i) => { if (i % step === 0 || i === nQ - 1) txt(pg, bold, String(n), gx0 + i * cw + cw / 2, y, cw < 12 ? 6 : 7.5, INK, 'center'); });
      y -= 16;
    };
    for (const per of data.periods) {
      header(per, false);
      for (const r of per.rows) {
        const sub = r.missing ? '' : [r.retake ? r.retake : '', r.earned ? `Earned ${r.earned} (recorded as 50%)` : '', r.missed.length ? 'Missed ' + r.missed.join(', ') : '', r.half.length ? 'Half ' + r.half.join(', ') : '',
          r.pending ? r.pending + ' not scored yet' : '', r.note ? 'Note: ' + r.note : ''].filter(Boolean).join('  ·  ');
        const subL = !r.missing && sub ? PrintBack.wrap(font, sub, 7.5, W - 2 * M - 12) : [], h = 15 + subL.length * 9.5;
        if (y - h < M + 14) header(per, true);
        txt(pg, r.missing ? font : bold, fit(bold, r.name, 9, nameW - 6), M + 3, y, 9, r.missing ? SOFT : INK);
        if (r.missing) txt(pg, font, 'Missing (no paper)', M + nameW, y, 8.5, SOFT);
        else {
          txt(pg, font, `${r.pts} / ${data.total}`, M + nameW + 0.62 * IN, y, 8.5, INK, 'right');
          txt(pg, font, r.pc, M + nameW + 1.05 * IN, y, 8.5, INK, 'right');
          txt(pg, bold, r.letter + (r.retake ? '  R' : ''), M + nameW + 1.12 * IN, y, 9, r.retake ? BAD : INK);
          r.marks.forEach((lvl, i) => {
            const cx = gx0 + i * cw + cw / 2, sc = Math.min(1, cw / 12);
            if (lvl === null) txt(pg, font, '?', cx, y, 7.5, SOFT, 'center');
            else if (lvl === 0.5) txt(pg, bold, '1/2', cx, y, cw < 12 ? 5 : 6.5, INK, 'center');
            else mark(pg, lvl, cx, y + 3, sc);
          });
          subL.forEach((l, i) => txt(pg, font, l, M + 12, y - 10 - i * 9.5, 7.5, SOFT));
        }
        y -= h - 4;
        pg.drawLine({ start: { x: M, y: y + 6 }, end: { x: W - M, y: y + 6 }, thickness: 0.4, color: RULE });
        y -= 6;
      }
      if (per.classPct?.length) {
        if (y < M + 30) header(per, true);
        txt(pg, bold, 'Class average per question', M + 3, y - 2, 8);
        per.classPct.forEach((v, i) => txt(pg, font, v === null ? '-' : String(v), gx0 + i * cw + cw / 2, y - 2, cw < 12 ? 5 : 6.5, v !== null && v < 60 ? BAD : INK, 'center'));
      }
    }
    return doc.save();
  }

  /* ---------- grade slips: 4 per letter sheet (2 x 2); a slip with a lot to say takes a half sheet ----------
     slips: [{ name, tag, period, title, score, total, letter, pc, missed: [{n, ans}], half: [{n, ans}], comments: [{n, text}], note, pending }] */
  async function gradeSlips(slips, showAnswers) {
    const doc = await PDFDocument.create(), [font, bold] = await PrintBack.fonts(doc);
    doc.setTitle('Grade slips');
    const W = 8.5 * IN, H = 11 * IN, cellW = W / 2, cellH = H / 2, pad = 0.35 * IN;
    const lineList = (s, w) => {
      const L = [], add = (t, f, size, col) => PrintBack.wrap(f, t, size, w).forEach(l => L.push([l, f, size, col]));
      const qs = list => list.map(m => showAnswers && m.ans ? `${m.n} (Ans: ${m.ans})` : String(m.n)).join(', ');
      if (s.retake) add(s.retake, bold, 11, BAD);
      if (s.earned) add(`Earned ${s.earned} · recorded as 50%`, font, 9, SOFT);
      if (s.missed.length) add('Missed: ' + qs(s.missed), bold, 9.5, INK);
      if (s.half.length) add('Half credit: ' + qs(s.half), bold, 9.5, INK);
      if (!s.missed.length && !s.half.length && !s.pending) add('Full credit on every question!', bold, 9.5, OK);
      if (s.pending) add(`${s.pending} question${s.pending > 1 ? 's are' : ' is'} not scored yet.`, font, 9, SOFT);
      if (s.comments.length) { L.push(['', font, 4, INK]); s.comments.forEach(c => add(`Q${c.n}: ${c.text}`, font, 9, INK)); }
      if (s.note) { L.push(['', font, 4, INK]); add(s.note, bold, 10, INK); }
      return L;
    };
    const head = 70;   // name, assignment and score block (points)
    const fits = (s, w, h) => lineList(s, w - 2 * pad).reduce((a, l) => a + l[2] * 1.35, 0) <= h - head - 2 * pad;
    let pg = null, slot = 4;   // slot: 0..3 on the current sheet
    const cut = p => {   // dashed cut lines
      p.drawLine({ start: { x: W / 2, y: 0.25 * IN }, end: { x: W / 2, y: H - 0.25 * IN }, thickness: 0.5, color: RULE, dashArray: [4, 4] });
      p.drawLine({ start: { x: 0.25 * IN, y: H / 2 }, end: { x: W - 0.25 * IN, y: H / 2 }, thickness: 0.5, color: RULE, dashArray: [4, 4] });
    };
    const draw = (s, x, yTop, w, h) => {
      const iw = w - 2 * pad; let y = yTop - pad - 12;
      txt(pg, bold, fit(bold, s.name, 13, iw - 0.7 * IN), x + pad, y, 13);
      txt(pg, font, s.tag, x + w - pad, y, 8, SOFT, 'right');
      y -= 13; txt(pg, font, fit(font, s.title, 8.5, iw), x + pad, y, 8.5, SOFT);
      y -= 24; txt(pg, bold, `${s.score} / ${s.total}`, x + pad, y, 18);
      txt(pg, bold, s.letter, x + pad + bold.widthOfTextAtSize(`${s.score} / ${s.total}`, 18) + 12, y, 18);
      txt(pg, font, s.pc + '%', x + w - pad, y, 10, SOFT, 'right');
      y -= 8; pg.drawLine({ start: { x: x + pad, y }, end: { x: x + w - pad, y }, thickness: 0.6, color: RULE }); y -= 13;
      const L = lineList(s, iw);
      for (let i = 0; i < L.length; i++) { const [l, f, size, col] = L[i];
        if (y - size * 1.35 < yTop - h + pad && i < L.length - 1) { txt(pg, font, '... (the rest is on the class report)', x + pad, y, 8.5, SOFT); break; }
        if (l) txt(pg, f, l, x + pad, y, size, col); y -= size * 1.35; }
    };
    for (const s of slips) {
      const big = !fits(s, cellW, cellH);
      if (big && slot % 2) slot++;                // a half-sheet slip starts on a fresh row
      if (slot >= 4) { pg = doc.addPage([W, H]); cut(pg); slot = 0; }
      const row = Math.floor(slot / 2), col = slot % 2, yTop = H - row * cellH;
      if (big) { pg.drawRectangle({ x: W / 2 - 3, y: yTop - cellH + 6, width: 6, height: cellH - 12, color: rgb(1, 1, 1) }); draw(s, 0, yTop, W, cellH); slot += 2; }
      else { draw(s, col * cellW, yTop, cellW, cellH); slot++; }
    }
    if (!pg) { pg = doc.addPage([W, H]); txt(pg, font, 'No papers to make slips for.', IN, H - IN, 12); }
    return doc.save();
  }

  return { classReport, gradeSlips };
})();
