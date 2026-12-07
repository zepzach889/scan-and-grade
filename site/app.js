(() => {
'use strict';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const f2 = x => (Math.round(x * 100) / 100).toFixed(2);
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

const STORE = 'scan-grade-v1';
const DEF_COMMENTS = ['Answer in complete sentences.', 'Add evidence from the textbook.', 'Explain why, not just what.', 'Check your spelling.', 'Answer both parts of the question.', 'Great detail!'];
const DEF_SCALE = [['A+', 97], ['A', 93], ['A-', 90], ['B+', 87], ['B', 83], ['B-', 80], ['C+', 77], ['C', 73], ['C-', 70], ['D+', 67], ['D', 63], ['D-', 60], ['F', 0]];
const LV = { 1: ['Full', 'l1'], 0.5: ['Half', 'l5'], 0: ['None', 'l0'] };

const fresh = () => ({ version: 1, key: null, periods: [], grades: {}, comments: DEF_COMMENTS.slice(), scale: DEF_SCALE.map(x => x.slice()), auto: true });
let S = (() => { try { const s = JSON.parse(localStorage.getItem(STORE)); return s && s.version === 1 ? s : fresh(); } catch { return fresh(); } })();
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch { } };
const IMG = {};   // period id -> [{ name, q: { n: dataURL } }]  (rebuilt from the scan, never saved)
const ui = { tab: 'setup', pid: S.periods[0]?.id || null, qi: 0, filter: 'all', sel: 0, lastSel: {}, busy: false };

function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => e.classList.remove('on'), 2200); }
const period = () => S.periods.find(p => p.id === ui.pid) || null;
const Q = () => S.key ? S.key.questions : [];
const totPts = () => Q().reduce((a, q) => a + (q.pts || 0), 0);
const letter = p => (S.scale.slice().sort((a, b) => b[1] - a[1]).find(([, m]) => p >= m - 1e-9) || ['F'])[0];
const typeName = q => q.type === 'mc' ? 'Multiple choice' : q.type === 'fill' ? 'Fill-in' : 'Written';

/* ---------------- scoring ---------------- */
const gk = (pid, pi, n) => pid + '|' + pi + '|' + n;
const grade = (pid, pi, n) => S.grades[gk(pid, pi, n)] || null;
const gset = (pid, pi, n) => S.grades[gk(pid, pi, n)] || (S.grades[gk(pid, pi, n)] = { lvl: null, cm: [] });
function suggestion(q, paper) {
  if (q.type !== 'mc') return null;
  const r = paper.reads?.[q.n];
  if (r === undefined) return null;
  if (r === '') return { c: 'yellow', lvl: 0, why: 'No bubble filled' };
  if (r.includes('+')) return { c: 'yellow', lvl: 0, why: 'Two bubbles filled (' + r + ')' };
  return r === q.answer ? { c: 'green', lvl: 1, why: 'Bubbled ' + r + ', matches key' } : { c: 'red', lvl: 0, why: 'Bubbled ' + r + ', key is ' + q.answer };
}
function effective(pid, pi, q) {
  const g = grade(pid, pi, q.n); if (g && g.lvl !== null) return g.lvl;
  const s = suggestion(q, period_by(pid).papers[pi]); return s && s.c !== 'yellow' ? s.lvl : null;
}
const period_by = pid => S.periods.find(p => p.id === pid);
const pending = (pid, pi, q) => effective(pid, pi, q) === null;
const paperScore = (pid, pi) => Q().reduce((a, q) => a + (q.pts || 0) * (effective(pid, pi, q) || 0), 0);

/* ---------------- rosters ---------------- */
function parseRoster(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split('\t').map(c => c.trim()).filter(c => c && !/^[\d\s\-#.()]+$/.test(c));
    if (!cells.length) continue;
    let name = cells[0];
    if (cells.length >= 2 && !/[\s,]/.test(cells[0]) && /^[A-Za-zÀ-ÿ'\-]+$/.test(cells[1])) name = cells[0] + ', ' + cells[1];
    out.push(name.replace(/\s+/g, ' '));
  }
  return out;
}
const tokens = s => s.toLowerCase().replace(/[^a-zà-ÿ'\s-]/g, ' ').split(/[\s-]+/).filter(Boolean);
function nameMatches(query, roster, taken) {
  const qt = tokens(query); if (!qt.length) return [];
  return roster.map(s => {
    const nt = tokens(s.name); let score = 0;
    for (const t of qt) { const hit = nt.find(x => x.startsWith(t)); if (!hit) return null; score += hit === t ? 2 : 1; }
    return { s, score: score - (taken.has(s.id) ? 5 : 0) };
  }).filter(Boolean).sort((a, b) => b.score - a.score).map(x => x.s).slice(0, 4);
}

/* ---------------- tabs ---------------- */
function setTab(t) {
  ui.tab = t;
  $$('nav button').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === t));
  ['setup', 'scans', 'grade', 'report'].forEach(k => $('#tab-' + k).hidden = k !== t);
  render();
}
function renderHeader() {
  $('#title').textContent = S.key ? S.key.title : 'Scan & Grade';
  $('#subtitle').textContent = S.key ? `${Q().length} questions · ${f2(totPts())} points · ${S.periods.length} period${S.periods.length === 1 ? '' : 's'}` : 'Load an answer key to start.';
  const segs = S.periods.map(p => `<button data-p="${esc(p.id)}" aria-pressed="${p.id === ui.pid}">${esc(p.name)}</button>`).join('') || '<span class="small" style="padding:6px 10px">Add a period in Setup</span>';
  $$('.periodSeg').forEach(e => e.innerHTML = segs);
}

/* ---------------- setup ---------------- */
function renderSetup() {
  $('#keyStatus').innerHTML = S.key ? `Loaded: <b>${esc(S.key.title)}</b>, ${Q().length} questions on ${S.key.pageCount} pages.` : 'No key loaded yet.';
  $('#periodList').innerHTML = S.periods.length ? '<div class="plist">' + S.periods.map(p =>
    `<div class="pitem"><span><b>${esc(p.name)}</b> · ${p.roster.length} students${p.papers?.length ? ' · ' + p.papers.length + ' papers scanned' : ''}</span>
     <span><button class="btn" data-editp="${esc(p.id)}">Edit</button> <button class="btn danger" data-delp="${esc(p.id)}">${ui.delAsk === p.id ? 'Click again to delete' : 'Delete'}</button></span></div>`).join('') + '</div>' : '';
  $('#keyCard').hidden = !S.key;
  if (!S.key) return;
  $('#keyBody').innerHTML = Q().map((q, i) => {
    let a;
    if (q.type === 'mc') a = `<select data-k="answer" data-i="${i}">${'ABCD'.split('').map(L => `<option${L === q.answer ? ' selected' : ''}>${L}</option>`).join('')}</select>`;
    else if (q.type === 'fill') a = `<input data-k="accept" data-i="${i}" value="${esc(q.accept.join(', '))}">`;
    else a = `<input data-k="keywords" data-i="${i}" value="${esc(q.keywords.join(', '))}">`;
    const th = q.type === 'written' ? ['full', 'half'].map(k => `<td><input class="num" type="number" min="0" data-k="${k}" data-i="${i}" value="${q[k]}"></td>`).join('') : '<td></td><td></td>';
    return `<tr><td>${q.n}</td><td style="white-space:nowrap">${typeName(q)}</td><td><input class="num" type="number" step="0.01" min="0" data-k="pts" data-i="${i}" value="${f2(q.pts)}"></td><td>${a}</td>${th}</tr>`;
  }).join('');
  $('#keyTotal').textContent = 'Total: ' + f2(totPts()) + ' points';
}
$('#keyFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const k = JSON.parse(await f.text());
    if (k.format !== 'scan-grade-key/1' || !Array.isArray(k.questions)) throw new Error('not a key file');
    const changed = S.key && (S.key.title !== k.title || S.key.code !== k.code);
    if (!k.questions.some(q => q.pts)) k.questions.forEach(q => q.pts = 100 / k.questions.length);
    S.key = k;
    if (changed) { S.grades = {}; S.periods.forEach(p => { p.papers = []; p.scan = null; delete IMG[p.id]; }); toast('New key loaded. Old scans and grades were cleared.'); }
    else toast('Key loaded: ' + k.title);
    save(); render();
  } catch (err) { toast('That file is not a Scan & Grade key file.'); }
});
$('#addPeriod').addEventListener('click', () => {
  const name = $('#pName').value.trim(), names = parseRoster($('#pRoster').value);
  if (!name) { $('#pMsg').textContent = 'Give the period a name.'; return; }
  if (!names.length) { $('#pMsg').textContent = 'Paste at least one name.'; return; }
  let p = S.periods.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (p) {
    const old = new Map(p.roster.map(s => [s.name.toLowerCase(), s.id]));
    p.roster = names.map((n, i) => ({ id: old.get(n.toLowerCase()) || 's' + Date.now().toString(36) + i, name: n }));
    $('#pMsg').textContent = `Updated ${p.name}: ${names.length} students.`;
  } else {
    p = { id: 'p' + Date.now().toString(36), name, roster: names.map((n, i) => ({ id: 's' + Date.now().toString(36) + i, name: n })), papers: [], scan: null };
    S.periods.push(p); $('#pMsg').textContent = `Added ${name}: ${names.length} students.`;
  }
  ui.pid = p.id; $('#pName').value = ''; $('#pRoster').value = ''; save(); render();
});
$('#split').addEventListener('click', () => { Q().forEach(q => q.pts = 100 / Q().length); save(); render(); toast('Points split evenly: ' + f2(100 / Q().length) + ' each'); });
$('#resetAsk').addEventListener('click', () => $('#resetConfirm').hidden = false);
$('#resetNo').addEventListener('click', () => $('#resetConfirm').hidden = true);
$('#resetYes').addEventListener('click', () => {
  S.key = null; S.grades = {}; S.periods.forEach(p => { p.papers = []; p.scan = null; delete IMG[p.id]; });
  $('#resetConfirm').hidden = true; save(); render(); toast('Assignment cleared. Rosters kept.');
});

/* ---------------- scans ---------------- */
function renderScans() {
  const p = period();
  if (!S.key || !p) { $('#scanCard').innerHTML = '<p class="empty">Load a key and add a period in Setup first.</p>'; $('#matchArea').innerHTML = ''; return; }
  const sc = p.scan, haveImg = !!IMG[p.id];
  const flags = (p.papers || []).flatMap((pp, i) => pp.flags.map(f => `Paper ${i + 1}: ${f}`)).concat(p.scanFlags || []);
  $('#scanCard').innerHTML = `<div class="row between"><h2>${esc(p.name)} scan</h2>
    <label class="btn main">${sc ? 'Load a different scan' : 'Load scanned PDF'}<input type="file" id="scanFile" accept="application/pdf,.pdf" hidden></label></div>
    ${ui.busy ? `<p class="small" id="progText">Reading pages…</p><div class="prog"><div id="progBar"></div></div>` : ''}
    ${sc ? `<p class="small">${esc(sc.file)} · ${sc.pages} pages → <b>${p.papers.length} papers</b>${haveImg ? '' : ' · <b>Reload this PDF to see the papers</b> (scans are not stored in backups)'}</p>` : '<p class="small">Scan the stack 2-sided to a PDF, then load it here. Everything is read on this computer.</p>'}
    ${flags.length ? '<p class="flag">' + flags.map(esc).join('<br>') + '</p>' : sc ? '<p class="small">Every page found and in order.</p>' : ''}`;
  renderMatch();
}
document.addEventListener('change', e => { if (e.target.id === 'scanFile') { const f = e.target.files[0]; e.target.value = ''; if (f) processScan(period(), f); } });

async function processScan(p, file) {
  if (ui.busy) return; ui.busy = true; renderScans();
  const key = S.key, imgs = [], papers = [], scanFlags = [];
  try {
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    let cur = null, curImg = null;
    for (let i = 1; i <= pdf.numPages; i++) {
      const pt = $('#progText'), pb = $('#progBar');
      if (pt) pt.textContent = `Reading page ${i} of ${pdf.numPages}…`; if (pb) pb.style.width = (i / pdf.numPages * 100) + '%';
      const r = await Vision.processPage(await pdf.getPage(i), key);
      if (r.error) { scanFlags.push(`PDF page ${i}: ${r.error}. It was skipped.`); continue; }
      if (r.page === 1 || !cur || r.page <= cur.pages[cur.pages.length - 1]) {
        if (cur && cur.pages.length < key.pageCount) cur.flags.push(`missing page${key.pageCount - cur.pages.length > 1 ? 's' : ''} (has ${cur.pages.join(', ')})`);
        cur = { pages: [], reads: {}, student: null, flags: [] }; curImg = { name: null, q: {} };
        papers.push(cur); imgs.push(curImg);
        if (r.page !== 1) cur.flags.push(`starts at worksheet page ${r.page}; page 1 is missing`);
      } else if (r.page > cur.pages[cur.pages.length - 1] + 1) cur.flags.push(`worksheet page ${cur.pages[cur.pages.length - 1] + 1} is missing`);
      cur.pages.push(r.page);
      if (r.page === key.nameBox.page) { const [x0, y0, x1, y1] = key.nameBox.box; curImg.name = Vision.crop(r.canvas, key, [x0 - 34, y0 - 2, x1 + 40, y1 + 12]); }
      for (const q of key.questions.filter(q => q.page === r.page)) {
        curImg.q[q.n] = Vision.crop(r.canvas, key, q.box);
        if (q.type === 'mc') cur.reads[q.n] = Vision.readBubbles(r.G, key, q);
      }
      await new Promise(res => setTimeout(res, 0));
    }
    if (cur && cur.pages.length < key.pageCount && !cur.flags.some(f => f.startsWith('missing'))) cur.flags.push(`missing the last page${key.pageCount - cur.pages.length > 1 ? 's' : ''}`);
    const same = p.scan && p.scan.file === file.name && p.scan.size === file.size && p.papers.length === papers.length;
    if (same) papers.forEach((pp, i) => pp.student = p.papers[i].student);
    else Object.keys(S.grades).forEach(k => { if (k.startsWith(p.id + '|')) delete S.grades[k]; });
    p.papers = papers; p.scanFlags = scanFlags; p.scan = { file: file.name, size: file.size, pages: pdf.numPages };
    IMG[p.id] = imgs; save();
    toast(`${papers.length} papers read from ${pdf.numPages} pages` + (same ? '; names and grades restored' : ''));
  } catch (err) { console.error(err); toast('Could not read that PDF.'); }
  ui.busy = false; render();
}

function renderMatch() {
  const p = period(), area = $('#matchArea');
  if (!p.papers?.length) { area.innerHTML = ''; return; }
  const taken = new Set(p.papers.map(x => x.student).filter(Boolean));
  const unmatched = p.roster.filter(s => !taken.has(s.id));
  const left = p.papers.filter(x => !x.student).length;
  area.innerHTML = `<div class="card"><div class="row between"><h2>Match names</h2><span class="small">${left ? left + ' papers left to match' : 'Every paper is matched.'}</span></div>
    <p class="small">Type part of the name and press Enter to take the top suggestion. Students with no paper will show as Missing in the report.</p>
    ${unmatched.length ? '<div class="chipset">' + unmatched.map(s => `<span>${esc(s.name)}</span>`).join('') + '</div>' : ''}
    <div class="mgrid">${p.papers.map((pp, i) => {
      const st = p.roster.find(s => s.id === pp.student), img = IMG[p.id]?.[i]?.name;
      return `<div class="mcard${st ? ' done' : ''}" data-pi="${i}"><div class="small">Paper ${i + 1}${pp.flags.length ? ' · <span class="flag">' + esc(pp.flags.join('; ')) + '</span>' : ''}</div>
        ${img ? `<img alt="Name written on paper ${i + 1}" src="${img}">` : '<p class="small">Reload the scan to see the name.</p>'}
        ${st ? `<div class="row between"><b>${esc(st.name)}</b><button class="btn" data-unmatch="${i}">Change</button></div>`
             : `<input data-mi="${i}" placeholder="Type a name…" autocomplete="off"><div class="sugs" data-sugs="${i}"></div>`}</div>`;
    }).join('')}</div></div>`;
}
function showSugs(i) {
  const p = period(), inp = $(`[data-mi="${i}"]`), box = $(`[data-sugs="${i}"]`); if (!inp || !box) return;
  const taken = new Set(p.papers.map(x => x.student).filter(Boolean));
  const list = nameMatches(inp.value, p.roster, taken);
  box.innerHTML = list.map(s => `<button data-assign="${i}" data-sid="${esc(s.id)}">${esc(s.name)}${taken.has(s.id) ? ' (already used)' : ''}</button>`).join('');
}
function assign(i, sid) {
  const p = period(), other = p.papers.findIndex(x => x.student === sid);
  if (other >= 0 && other !== i) { p.papers[other].student = null; toast('That name was on paper ' + (other + 1) + '; it is unmatched now.'); }
  p.papers[i].student = sid; save(); render();
  const next = p.papers.findIndex((x, j) => !x.student && j > i);
  const nxt = $(`[data-mi="${next >= 0 ? next : p.papers.findIndex(x => !x.student)}"]`);
  if (nxt) { nxt.focus(); nxt.scrollIntoView({ block: 'nearest' }); }
}
document.addEventListener('input', e => { if (e.target.dataset.mi !== undefined) showSugs(+e.target.dataset.mi); });
document.addEventListener('keydown', e => {
  if (e.target.dataset?.mi === undefined || e.key !== 'Enter') return;
  const b = $(`[data-sugs="${e.target.dataset.mi}"] button`); if (b) { e.preventDefault(); assign(+b.dataset.assign, b.dataset.sid); }
});

/* ---------------- grading ---------------- */
const studentName = (p, pi) => p.roster.find(s => s.id === p.papers[pi].student)?.name || 'Paper ' + (pi + 1) + ' (no name matched)';
function items() {
  const p = period(), q = Q()[ui.qi];
  return p.papers.map((pp, pi) => pi).filter(pi => {
    const e = effective(p.id, pi, q);
    return ui.filter === 'all' || (ui.filter === 'rev' ? e === null : ui.filter === 'ok' ? e > 0 : e === 0);
  });
}
function goQ(n, msg) { ui.lastSel[ui.pid + '|' + ui.qi] = ui.sel; ui.qi = (n + Q().length) % Q().length; ui.sel = ui.lastSel[ui.pid + '|' + ui.qi] || 0; toast(msg || 'Question ' + Q()[ui.qi].n); }
function maybeAdvance() {
  const p = period(), L = Q(); if (!S.auto || p.papers.some((x, pi) => pending(p.id, pi, L[ui.qi]))) return;
  for (let d = 1; d < L.length; d++) { const n = (ui.qi + d) % L.length; if (p.papers.some((x, pi) => pending(p.id, pi, L[n]))) { goQ(n, `Question ${L[ui.qi].n} finished · moving to Question ${L[n].n}`); return; } }
  toast('Every question is graded for ' + p.name);
}
function renderGrade() {
  const p = period();
  if (!S.key || !p || !p.papers?.length) { $('#rail').innerHTML = ''; $('#qhead').innerHTML = '<p class="empty">Load this period\'s scan in step 2 first.</p>'; $('#counts').innerHTML = ''; $('#tiles').innerHTML = ''; $('#detail').innerHTML = ''; $('#gradeNote').textContent = ''; return; }
  const L = Q(), q = L[ui.qi], imgs = IMG[p.id];
  $('#gradeNote').textContent = `${p.papers.length} papers` + (imgs ? '' : ' · reload the scan in step 2 to see answers');
  $('#auto').checked = S.auto;
  $('#rail').innerHTML = L.map((x, i) => { const n = p.papers.filter((pp, pi) => pending(p.id, pi, x)).length;
    return `<button class="qb" data-q="${i}" aria-current="${i === ui.qi}"><span class="qn">${x.n}</span><span class="t">${typeName(x)}</span><span class="pend${n ? '' : ' done'}">${n || '✓'}</span></button>`; }).join('');
  let ans = q.type === 'mc' ? `Key: <b>${esc(q.answer)}</b> · ${esc(q.options?.['ABCD'.indexOf(q.answer)] || '')}` : q.type === 'fill' ? `Accepted: <b>${esc(q.accept.join(', '))}</b>` : 'Look for: ' + q.keywords.map(k => `<span class="kw">${esc(k)}</span>`).join('');
  $('#qhead').innerHTML = `<div class="meta"><span>Question <b>${q.n}</b> of ${L.length}</span><span><b>${f2(q.pts)}</b> points</span><span>${typeName(q)}</span></div><h2>${esc(q.stem || '')}</h2><div class="meta">${ans}</div>`;
  const c = { rev: 0, ok: 0, bad: 0 };
  p.papers.forEach((pp, pi) => { const e = effective(p.id, pi, q); if (e === null) c.rev++; else if (e > 0) c.ok++; else c.bad++; });
  const ch = (k, label, col, n) => `<button class="chip" data-f="${k}" aria-pressed="${ui.filter === k}">${col ? `<span class="dot" style="background:var(${col})"></span>` : ''}${label} · ${n}</button>`;
  $('#counts').innerHTML = ch('all', 'All papers', null, p.papers.length) + ch('rev', 'Needs you', '--rev', c.rev) + ch('ok', 'Credit', '--ok', c.ok) + ch('bad', 'No credit', '--bad', c.bad) +
    (q.type === 'mc' ? '<button class="chip" id="acceptAll">Accept all bubble readings</button>' : '');
  const V = items(); if (ui.sel >= V.length) ui.sel = Math.max(0, V.length - 1);
  $('#tiles').className = 'tiles' + (q.type === 'written' ? ' wide' : '');
  $('#tiles').innerHTML = V.length ? V.map((pi, i) => {
    const g = grade(p.id, pi, q.n), sg = suggestion(q, p.papers[pi]), done = g && g.lvl !== null;
    const lvl = done ? g.lvl : sg?.lvl, col = done ? (lvl === 1 ? 'green' : lvl === 0 ? 'red' : 'yellow') : sg ? sg.c : 'yellow';
    const img = imgs?.[pi]?.q[q.n];
    const foot = done ? `<span class="badge ${LV[lvl][1]}">${LV[lvl][0]} · ${f2(q.pts * lvl)}</span>` : sg ? `<span class="sugg ${sg.c}">${esc(sg.why)}</span>` : '<span class="sugg">Needs your score</span>';
    return `<div class="tile ${col}${i === ui.sel ? ' sel' : ''}" tabindex="0" data-i="${i}"><div class="who">${esc(studentName(p, pi))}</div>
      ${img ? `<img alt="Answer to question ${q.n}" src="${img}">` : '<p class="small">Scan not loaded</p>'}
      <div class="foot">${foot}${done && g.cm.length ? `<span class="cm">${g.cm.length} comment${g.cm.length > 1 ? 's' : ''}</span>` : ''}</div></div>`;
  }).join('') : `<p class="empty">Nothing in this pile.${ui.filter === 'rev' ? ' Every answer on this question is settled.' : ''}</p>`;
  renderDetail();
}
function renderDetail() {
  const p = period(), q = Q()[ui.qi], pi = items()[ui.sel];
  if (pi === undefined) { $('#detail').innerHTML = '<h3>Nothing selected</h3>'; return; }
  const g = grade(p.id, pi, q.n), sg = suggestion(q, p.papers[pi]), lvl = g ? g.lvl : null;
  $('#detail').innerHTML = `<h3 style="color:var(--ink)">${esc(studentName(p, pi))}</h3>
    <p class="small">${sg ? 'Bubble reading: ' + esc(sg.why) : 'No automatic reading for this question yet.'}</p>
    <div class="lv">${[1, 0.5, 0].map(v => `<button data-l="${v}" class="${lvl === v ? 'on' : ''}">${LV[v][0]}<br><span class="small">${f2(q.pts * v)}</span></button>`).join('')}</div>
    ${q.type === 'written' ? '<button class="btn" id="nc" style="width:100%">Not complete sentences <kbd>C</kbd></button>' : ''}
    <h3 style="margin-top:12px">Comments for the paper</h3>
    <div class="cbank">${S.comments.slice(0, 9).map((c, i) => `<button data-c="${i}" class="${g?.cm.includes(i) ? 'on' : ''}">${i < 6 ? `<kbd>${i + 1}</kbd>` : ''}${esc(c)}</button>`).join('')}</div>`;
}
function setLevel(lvl) {
  const p = period(), q = Q()[ui.qi], pi = items()[ui.sel]; if (pi === undefined) return;
  gset(p.id, pi, q.n).lvl = lvl; if (ui.filter !== 'rev') ui.sel = Math.min(items().length - 1, ui.sel + 1);
  save(); maybeAdvance(); render();
}
function notComplete() {
  const p = period(), q = Q()[ui.qi], pi = items()[ui.sel]; if (pi === undefined || q.type !== 'written') return;
  const g = gset(p.id, pi, q.n), cur = g.lvl !== null ? g.lvl : 1;
  g.lvl = cur === 1 ? 0.5 : 0; if (!g.cm.includes(0)) g.cm.push(0);
  toast('Dropped one level · comment added'); save(); maybeAdvance(); render();
}
function toggleComment(c) {
  const p = period(), q = Q()[ui.qi], pi = items()[ui.sel]; if (pi === undefined) return;
  const g = gset(p.id, pi, q.n), at = g.cm.indexOf(c); at >= 0 ? g.cm.splice(at, 1) : g.cm.push(c);
  if (g.lvl === null) { const sg = suggestion(q, period().papers[pi]); if (sg) g.lvl = sg.lvl; }
  save(); render();
}
document.addEventListener('keydown', e => {
  if (ui.tab !== 'grade' || e.target.matches('input,select,textarea') || e.metaKey || e.ctrlKey || e.altKey || !period()?.papers?.length) return;
  const k = e.key, V = items(), p = period(), q = Q()[ui.qi];
  if (k === 'ArrowRight') ui.sel = Math.min(V.length - 1, ui.sel + 1);
  else if (k === 'ArrowLeft') ui.sel = Math.max(0, ui.sel - 1);
  else if (k === 'ArrowDown') goQ(ui.qi + 1);
  else if (k === 'ArrowUp') goQ(ui.qi - 1);
  else if (k === 'Enter') { const pi = V[ui.sel], sg = pi !== undefined && suggestion(q, p.papers[pi]); if (sg) { e.preventDefault(); setLevel(sg.lvl); } return; }
  else if (/^[fhn]$/i.test(k)) { e.preventDefault(); setLevel({ f: 1, h: 0.5, n: 0 }[k.toLowerCase()]); return; }
  else if (/^c$/i.test(k)) { e.preventDefault(); notComplete(); return; }
  else if (/^[1-6]$/.test(k)) { e.preventDefault(); toggleComment(+k - 1); return; }
  else return;
  e.preventDefault(); render();
  const s = $('.tile.sel'); if (s) { s.focus({ preventScroll: true }); s.scrollIntoView({ block: 'nearest' }); }
});

/* ---------------- report ---------------- */
function renderReport() {
  const p = period();
  if (!S.key || !p) { $('#repTitle').textContent = 'Gradebook report'; $('#repNote').textContent = 'Load a key and add a period first.'; $('#repBody').innerHTML = ''; $('#qa').innerHTML = ''; renderScale(); return; }
  const tp = totPts(), papers = p.papers || [];
  $('#repTitle').textContent = p.name + ' · in gradebook order';
  const unmatched = papers.filter(x => !x.student).length;
  const waiting = papers.filter((x, pi) => Q().some(q => pending(p.id, pi, q))).length;
  $('#repNote').textContent = [unmatched ? `${unmatched} paper${unmatched > 1 ? 's are' : ' is'} not matched to a name yet (step 2).` : '',
    waiting ? `${waiting} paper${waiting > 1 ? 's have' : ' has'} answers still waiting for you; unscored answers count as 0 for now.` : papers.length ? 'Every paper is fully graded. Type straight down the column.' : 'No scan loaded for this period yet.'].filter(Boolean).join(' ');
  $('#repBody').innerHTML = p.roster.map(s => {
    const pi = papers.findIndex(x => x.student === s.id);
    if (pi < 0) return `<tr class="miss"><td>${esc(s.name)}</td><td class="n">—</td><td class="n">—</td><td>—</td><td><span class="st m">Missing</span></td></tr>`;
    const pts = paperScore(p.id, pi), pc = tp ? pts / tp * 100 : 0, n = Q().filter(q => pending(p.id, pi, q)).length;
    return `<tr><td>${esc(s.name)}</td><td class="n">${f2(pts)} / ${f2(tp)}</td><td class="n">${pc.toFixed(1)}</td><td><b>${letter(pc)}</b></td><td>${n ? `<span class="st p">${n} to review</span>` : '<span class="st r">Ready</span>'}</td></tr>`;
  }).join('');
  $('#qa').innerHTML = Q().map(q => {
    const v = papers.map((x, pi) => effective(p.id, pi, q)).filter(x => x !== null);
    const r = v.length ? v.reduce((a, b) => a + b, 0) / v.length * 100 : null;
    return `<span>Q${q.n}</span><div class="tr"><div class="fl${r !== null && r < 60 ? ' lo' : ''}" style="width:${r ?? 0}%"></div></div><span class="r">${r === null ? '—' : r.toFixed(0) + '%'}</span>`;
  }).join('');
  renderScale();
}
function renderScale() {
  $('#scale').innerHTML = S.scale.map(([l, m], i) => `<label>${esc(l)}<input type="number" data-sc="${i}" value="${m}"${l === 'F' ? ' disabled' : ''}></label>`).join('');
  if (document.activeElement !== $('#commentsBox')) $('#commentsBox').value = S.comments.join('\n');
}

/* ---------------- backup ---------------- */
$('#saveBackup').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(S, null, 1)], { type: 'application/json' });
  const d = new Date(), stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = `${(S.key?.title || 'Scan and Grade').replace(/[^\w\s.-]/g, '')} backup ${stamp}.json`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('Backup saved to your downloads. Scans are not included.');
});
$('#loadBackup').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const s = JSON.parse(await f.text()); if (s.version !== 1 || !Array.isArray(s.periods)) throw 0;
    S = s; Object.keys(IMG).forEach(k => delete IMG[k]); ui.pid = S.periods[0]?.id || null; ui.qi = 0; ui.sel = 0; save(); render();
    toast('Backup loaded. Reload each period\'s scan PDF in step 2 to see the papers.');
  } catch { toast('That file is not a Scan & Grade backup.'); }
});

/* ---------------- shared events ---------------- */
document.addEventListener('click', e => {
  const t = e.target.closest('button,.tile'); if (!t) return;
  if (t.dataset.tab) return setTab(t.dataset.tab);
  if (t.dataset.p) { ui.pid = t.dataset.p; ui.sel = 0; return render(); }
  if (t.dataset.delp) { if (ui.delAsk === t.dataset.delp) { S.periods = S.periods.filter(p => p.id !== t.dataset.delp); Object.keys(S.grades).forEach(k => { if (k.startsWith(t.dataset.delp + '|')) delete S.grades[k]; }); ui.delAsk = null; if (ui.pid === t.dataset.delp) ui.pid = S.periods[0]?.id || null; save(); } else ui.delAsk = t.dataset.delp; return render(); }
  if (t.dataset.editp) { const p = S.periods.find(x => x.id === t.dataset.editp); $('#pName').value = p.name; $('#pRoster').value = p.roster.map(s => s.name).join('\n'); $('#pMsg').textContent = 'Edit the names, then press Add period to save.'; return; }
  if (t.dataset.assign !== undefined) return assign(+t.dataset.assign, t.dataset.sid);
  if (t.dataset.unmatch !== undefined) { period().papers[+t.dataset.unmatch].student = null; save(); render(); const i = $(`[data-mi="${t.dataset.unmatch}"]`); if (i) i.focus(); return; }
  if (t.classList.contains('qb')) { goQ(+t.dataset.q); return render(); }
  if (t.dataset.f) { ui.filter = t.dataset.f; ui.sel = 0; return render(); }
  if (t.id === 'acceptAll') { const p = period(), q = Q()[ui.qi]; p.papers.forEach((pp, pi) => { const g = gset(p.id, pi, q.n), sg = suggestion(q, pp); if (g.lvl === null && sg) g.lvl = sg.lvl; }); toast('Bubble readings accepted'); save(); maybeAdvance(); return render(); }
  if (t.classList.contains('tile')) { ui.sel = +t.dataset.i; return renderGrade(); }
  if (t.dataset.l !== undefined) return setLevel(+t.dataset.l);
  if (t.dataset.c !== undefined) return toggleComment(+t.dataset.c);
  if (t.id === 'nc') return notComplete();
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'auto') { S.auto = t.checked; return save(); }
  if (t.id === 'commentsBox') { const lines = t.value.split('\n').map(x => x.trim()).filter(Boolean); if (lines.length) { S.comments = lines; save(); } return; }
  if (t.dataset.sc !== undefined) { const v = parseFloat(t.value); if (!isNaN(v)) { S.scale[+t.dataset.sc][1] = v; save(); renderReport(); } return; }
  if (t.dataset.i === undefined || !S.key) return;
  const q = Q()[+t.dataset.i], k = t.dataset.k;
  if (k === 'pts') { const v = parseFloat(t.value); if (!isNaN(v) && v >= 0) q.pts = v; }
  else if (k === 'answer') q.answer = t.value;
  else if (k === 'accept' || k === 'keywords') q[k] = t.value.split(',').map(x => x.trim()).filter(Boolean);
  else if (k === 'full' || k === 'half') { const v = parseInt(t.value); if (!isNaN(v)) q[k] = v; }
  save(); $('#keyTotal').textContent = 'Total: ' + f2(totPts()) + ' points'; renderHeader();
});
document.addEventListener('change', e => { if (e.target.dataset.k === 'answer') render(); });

function render() {
  if (ui.pid && !period()) ui.pid = S.periods[0]?.id || null;
  if (!ui.pid && S.periods.length) ui.pid = S.periods[0].id;
  if (ui.qi >= Q().length) ui.qi = 0;
  renderHeader();
  if (ui.tab === 'setup') renderSetup();
  if (ui.tab === 'scans') renderScans();
  if (ui.tab === 'grade') renderGrade();
  if (ui.tab === 'report') renderReport();
}
setTab(S.key ? 'scans' : 'setup');
})();
