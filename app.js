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
const PDFS = {};  // period id -> the loaded scan (for previews and digital copies; never saved)
const FILES = {}; // period id -> the scan files picked this session (never saved)
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
// several scanned PDFs read as one stack, in file-name order (the order the copier numbers them)
async function openStack(files) {
  const docs = [];
  for (const f of files) docs.push(await pdfjsLib.getDocument({ data: await f.arrayBuffer() }).promise);
  const starts = []; let n = 0; docs.forEach(d => { starts.push(n); n += d.numPages; });
  const locate = i => { let k = docs.length - 1; while (k > 0 && starts[k] >= i) k--; return { k, j: i - starts[k] }; };
  return { numPages: n, docs, locate, getPage: i => { const { k, j } = locate(i); return docs[k].getPage(j); } };
}
// which file and page a stack page is, in words
function where(p, idx) {
  const fs = p.scan?.files;
  if (!fs || fs.length < 2) return `PDF page ${idx}`;
  let k = 0, j = idx; while (k < fs.length - 1 && j > fs[k].pages) { j -= fs[k].pages; k++; }
  return `File ${k + 1} (${fs[k].name}), page ${j}`;
}
// a stable label for one scanned page: file name, size and page within that file (old single-file scans included)
function srcKeys(scan) {
  const fs = scan?.files || (scan?.file ? [{ name: scan.file, size: scan.size, pages: scan.pages }] : []), out = [];
  fs.forEach(f => { for (let j = 1; j <= f.pages; j++) out.push(f.name + '|' + f.size + '|' + j); });
  return out;
}
// Default copier correction, measured from the Dec 7 print-over test (where a mark aimed at x,y actually lands)
const DEF_CALIB = { front: [0.95596, -0.00043, 0.0045, 0.96554, 11.94849, 15.48719], back: [0.95758, -0.00158, -0.00241, 0.96867, 18.85237, 13.8368], source: 'Dec 7 print-over test' };
// One 2-sided job: measured from the Dec 8 2-sided test (backs print first with the stack loaded face up)
const DEF_CALIB2 = { front: [0.95094, -0.00267, -0.00089, 0.96747, 19.53908, 13.59014], back: [0.95581, 0.00008, 0.00435, 0.96574, 12.89879, 13.75557], source: 'Dec 8 2-sided test' };
if (!S.calib) S.calib = JSON.parse(JSON.stringify(DEF_CALIB));
if (!S.calib2) S.calib2 = JSON.parse(JSON.stringify(DEF_CALIB2));
if (!S.printMode) S.printMode = 'duplex';
if (S.backFirst === undefined) S.backFirst = true;
if (!S.nameSort) S.nameSort = 'first';
if (!S.ink) S.ink = '#b8322a';
if (!S.notes) S.notes = { load: '', flip: '' };
if (S.notes.load2 === undefined) S.notes.load2 = 'Face up, right way up, first paper on top';
if (!S.readerModel) S.readerModel = 'standard';
if (S.readWritten === undefined) S.readWritten = true;
if (S.ocrV !== 2) { S.periods.forEach(p => (p.papers || []).forEach(pp => delete pp.ocr)); S.ocrV = 2; }
// 3.6: comments used to be saved as positions in the comment list; save their words instead
function fixComments() { Object.values(S.grades || {}).forEach(g => { if (g.cm) g.cm = g.cm.map(c => typeof c === 'number' ? S.comments[c] : c).filter(Boolean); }); }
fixComments(); save();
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
const normWord = t => String(t).toLowerCase().replace(/[^a-zà-ÿ' ]/g, ' ').replace(/\s+/g, ' ').trim();
function lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const cur = [i]; for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[n];
}
// does noisy handwriting text contain this keyword (allowing small misreadings)?
function fuzzyHas(text, kw) {
  const t = normWord(text), k = normWord(kw); if (!k) return false; if (t.includes(k)) return true;
  const words = t.split(' '), n = k.split(' ').length, tol = Math.floor(k.length * 0.2);
  for (let i = 0; i + n <= words.length; i++) {
    const w = words.slice(i, i + n).join(' ');
    if (lev(w, k) <= tol || (k.length >= 5 && w.startsWith(k.slice(0, -1)))) return true;
  }
  return false;
}
function suggestion(q, paper) {
  if (q.type === 'mc') {
    const r = paper.reads?.[q.n];
    if (r === undefined) return null;
    if (paper.borrowed?.includes(q.page)) return { c: 'yellow', lvl: r === q.answer ? 1 : 0, why: (r ? 'Probably ' + r : 'Probably blank') + '; this page was hard to line up, so check it' };
    if (r === '') return { c: 'yellow', lvl: 0, why: 'No bubble filled' };
    if (r.includes('+')) return { c: 'yellow', lvl: 0, why: 'Two bubbles filled (' + r + ')' };
    return r === q.answer ? { c: 'green', lvl: 1, why: 'Bubbled ' + r + ', matches key' } : { c: 'red', lvl: 0, why: 'Bubbled ' + r + ', key is ' + q.answer };
  }
  const o = paper.ocr?.q?.[q.n];
  if (o === undefined || typeof o !== 'object') return null;
  if (o.blank) return { c: 'yellow', lvl: 0, why: 'Looks blank' };
  if (q.type === 'fill') {
    const ok = q.accept.some(w => normWord(w) === normWord(o.best)), sure = o.agree && o.margin > 0.25;
    if (ok) return sure ? { c: 'green', lvl: 1, why: 'Looks like ' + o.best } : { c: 'yellow', lvl: 1, why: 'Probably ' + o.best + '; check the spelling' };
    return sure ? { c: 'red', lvl: 0, why: 'Looks like ' + o.best } : { c: 'yellow', lvl: 0, why: 'Probably ' + o.best };
  }
  if (!S.readWritten || !o.lines) return null;
  const hits = new Set(), hitLines = [];
  for (const [l, t] of Object.entries(o.lines)) { const h = (q.keywords || []).filter(k => fuzzyHas(t, k)); h.forEach(k => hits.add(k)); if (h.length) hitLines.push(+l); }
  const n = hits.size, lvl = n >= (q.full ?? 2) ? 1 : n >= (q.half ?? 1) ? 0.5 : 0;
  return { c: 'yellow', lvl, why: n ? 'Found: ' + [...hits].join(', ') : 'No keywords found', hitLines };
}
function effective(pid, pi, q) {
  const g = grade(pid, pi, q.n); if (g && g.lvl !== null) return g.lvl;
  const s = suggestion(q, period_by(pid).papers[pi]); return s && s.c !== 'yellow' ? s.lvl : null;
}
const period_by = pid => S.periods.find(p => p.id === pid);
const pending = (pid, pi, q) => effective(pid, pi, q) === null;
// the overall note for a whole paper (prints across the top of page 1)
const noteOf = (pid, pi) => S.grades[gk(pid, pi, 'note')]?.note || '';
function setNote(pid, pi, t) { const k = gk(pid, pi, 'note'); if (t) S.grades[k] = { lvl: null, cm: [], note: t }; else delete S.grades[k]; }
// every comment on one answer: bank comments + the teacher's own
const commentsOf = g => g ? [...(g.cm || []), ...(g.own ? [g.own] : [])] : [];
/* comment codes: a short code per list comment prints in the margin; the full wording goes in a key at the bottom of the page */
if (!S.ccodes) S.ccodes = {};
{ const DEF_CODES = { 'Answer in complete sentences.': 'CS', 'Add evidence from the textbook.': 'EV', 'Explain why, not just what.': 'WHY', 'Check your spelling.': 'SP', 'Answer both parts of the question.': 'BP', 'Great detail!': 'GD' };
  Object.entries(DEF_CODES).forEach(([t, c]) => { if (!S.ccodes[t]) S.ccodes[t] = c; }); }
function autoCode(text, taken) {
  const words = text.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(w => w && !/^(the|a|an|of|to|and|or|your|you|not|just|from|on|in|for|is|it|be)$/i.test(w));
  const tries = [words.slice(0, 2).map(w => w[0]).join(''), words.slice(0, 3).map(w => w[0]).join(''), (words[0] || 'C').slice(0, 2), (words[0] || 'C').slice(0, 3)].map(s => s.toUpperCase()).filter(Boolean);
  for (const t of tries) if (!taken.has(t)) return t;
  for (let i = 2; ; i++) { const t = (tries[0] || 'C') + i; if (!taken.has(t)) return t; }
}
// make sure every comment in the list has a code, and no two list comments share one
function ensureCodes() {
  const taken = new Set();
  S.comments.forEach(t => { const c = S.ccodes[t]; if (c && !taken.has(c)) taken.add(c); else S.ccodes[t] = autoCode(t, taken), taken.add(S.ccodes[t]); });
}
ensureCodes();
const codeFor = t => S.ccodes[t] || (S.ccodes[t] = autoCode(t, new Set(Object.values(S.ccodes))));
const bankText = () => S.comments.map(t => codeFor(t) + ' = ' + t).join('\n');
function parseBank(value) {
  const out = [], codes = {};
  value.split('\n').map(x => x.trim()).filter(Boolean).forEach(line => {
    const m = line.match(/^([A-Za-z0-9]{1,4})\s*=\s*(.+)$/), text = (m ? m[2] : line).trim(); if (!text || out.includes(text)) return;
    out.push(text); if (m) codes[text] = m[1].toUpperCase();
  });
  if (!out.length) return false;
  S.comments = out; out.forEach(t => { if (codes[t]) S.ccodes[t] = codes[t]; else if (!S.ccodes[t]) delete S.ccodes[t]; });
  ensureCodes(); return true;
}
const showAns = () => S.key?.showAns !== false;
// the correct answer to print beside a missed question (multiple choice and fill-ins only)
const ansText = q => q.type === 'mc' ? q.answer : q.type === 'fill' ? (q.accept || [])[0] || '' : '';
const paperScore = (pid, pi) => Q().reduce((a, q) => a + (q.pts || 0) * (effective(pid, pi, q) || 0), 0);
// 3.8: regular assignments never go below 50% F; tests below 60% can be retaken
const isTest = () => S.key ? (S.key.kind ? S.key.kind === 'test' : /\b(test|assessment|quiz)\b/i.test(S.key.title || '')) : false;
function retakeText() {
  const d = S.key?.retakeBy; if (!d) return 'Retake eligible';
  const [y, m, dd] = d.split('-').map(Number);
  return 'Retake by ' + new Date(y, m - 1, dd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
// the grade that goes in the gradebook, plus what was actually earned
function finalScore(pid, pi) {
  const tp = totPts(), raw = paperScore(pid, pi), rawPc = tp ? raw / tp * 100 : 0, test = isTest();
  const floored = !test && tp > 0 && rawPc < 50, pts = floored ? tp * 0.5 : raw, pc = floored ? 50 : rawPc;
  return { raw, pts, pc, letter: letter(pc), floored, retake: test && rawPc < 60 };
}

/* ---------------- rosters ---------------- */
// "Last, First" splits at the comma; "First Last" uses the last word as the last name
function splitName(n) {
  n = String(n).trim();
  if (n.includes(',')) { const [l, ...r] = n.split(','); return { first: r.join(',').trim(), last: l.trim() }; }
  const w = n.split(/\s+/); return w.length < 2 ? { first: n, last: '' } : { first: w.slice(0, -1).join(' '), last: w[w.length - 1] };
}
// how a student's name is shown, following the "Sort names by" setting
function showName(s) {
  if (S.nameSort === 'roster') return s.name;
  const { first, last } = splitName(s.name);
  if (!last) return first;
  return S.nameSort === 'last' ? `${last}, ${first}` : `${first} ${last}`;
}
function sortedRoster(roster) {
  if (S.nameSort === 'roster') return roster.slice();
  const cmp = (x, y) => x.localeCompare(y, undefined, { sensitivity: 'base' });
  return roster.slice().sort((a, b) => { const A = splitName(a.name), B = splitName(b.name);
    return S.nameSort === 'last' ? cmp(A.last, B.last) || cmp(A.first, B.first) : cmp(A.first, B.first) || cmp(A.last, B.last); });
}
const SORT_LABEL = { first: 'sorted by first name', last: 'sorted by last name', roster: 'in roster order' };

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
  ['setup', 'scans', 'grade', 'report', 'print'].forEach(k => $('#tab-' + k).hidden = k !== t);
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
  const cs = $('#commentsSetup'); if (cs && document.activeElement !== cs) cs.value = bankText();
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
  const t = isTest();
  $('#kindRow').innerHTML = `<span class="small"><b>This assignment is a</b></span>
    <label class="radio"><input type="radio" name="akind" value="regular"${t ? '' : ' checked'}> Regular assignment <span class="small">(lowest grade 50% F)</span></label>
    <label class="radio"><input type="radio" name="akind" value="test"${t ? ' checked' : ''}> Test <span class="small">(retake below 60%)</span></label>
    ${t ? `<label class="small">Retake by <input type="date" id="retakeBy" value="${esc(S.key.retakeBy || '')}"></label>` : ''}`;
}
document.addEventListener('change', e => {
  if (e.target.name === 'akind' && S.key) { S.key.kind = e.target.value; save(); render(); toast(e.target.value === 'test' ? 'Set as a test: scores below 60% get a retake note' : 'Set as a regular assignment: lowest grade is 50% F'); }
  if (e.target.id === 'retakeBy' && S.key) { S.key.retakeBy = e.target.value; save(); }
});
$('#keyFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const k = JSON.parse(await f.text());
    if (k.format !== 'scan-grade-key/1' || !Array.isArray(k.questions)) throw new Error('not a key file');
    const changed = S.key && (S.key.title !== k.title || S.key.code !== k.code);
    if (!k.questions.some(q => q.pts)) k.questions.forEach(q => q.pts = 100 / k.questions.length);
    S.key = k;
    if (changed) { S.grades = {}; S.periods.forEach(p => { p.papers = []; p.scan = null; delete IMG[p.id]; delete FILES[p.id]; }); toast('New key loaded. Old scans and grades were cleared.'); }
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
  S.key = null; S.grades = {}; S.periods.forEach(p => { p.papers = []; p.scan = null; delete IMG[p.id]; delete FILES[p.id]; });
  $('#resetConfirm').hidden = true; save(); render(); toast('Assignment cleared. Rosters kept.');
});

/* ---------------- scans ---------------- */
function renderScans() {
  const p = period();
  if (!S.key || !p) { $('#scanCard').innerHTML = '<p class="empty">Load a key and add a period in Setup first.</p>'; $('#matchArea').innerHTML = ''; return; }
  const sc = p.scan, haveImg = !!IMG[p.id];
  const flags = (p.papers || []).flatMap((pp, i) => pp.flags.map(f => `Paper ${i + 1}: ${f}`)).concat(p.scanFlags || []);
  const skipped = (p.skipped || []).map(s => `<div class="skip"><span class="flag">${esc(where(p, s.idx))}: ${esc(s.msg)}. It was skipped.</span>
      ${PDFS[p.id] ? `<button class="btn" data-fixpg="${s.idx}">Fix this page</button>` : '<span class="small">Reload the scan to fix it.</span>'}</div>`).join('');
  const fs = sc ? (sc.files || [{ name: sc.file, pages: sc.pages }]) : [], live = !!FILES[p.id]?.length && haveImg;
  const pick = (id, label, main) => `<label class="btn${main ? ' main' : ''}">${label}<input type="file" id="${id}" accept="application/pdf,.pdf" multiple hidden></label>`;
  $('#scanCard').innerHTML = `<div class="row between"><h2>${esc(p.name)} scan</h2>
    <div class="row">${!sc ? pick('scanFile', 'Load scanned PDFs', true) : live ? pick('scanAdd', 'Add more scans', true) + pick('scanFile', 'Start over with new scans') : pick('scanFile', fs.length > 1 ? 'Reload the scan files' : 'Reload the scan', true)}</div></div>
    ${ui.busy ? `<p class="small" id="progText">Reading pages…</p><div class="prog"><div id="progBar"></div></div>` : ''}
    ${sc ? `<p class="small">${fs.length > 1 ? fs.length + ' files' : esc(fs[0].name)} · ${sc.pages} pages → <b>${p.papers.length} papers</b>${haveImg ? '' : ` · <b>Reload ${fs.length > 1 ? 'all ' + fs.length + ' files' : 'this PDF'} to see the papers</b> (scans are not stored in backups). Your names and grades come back.`}</p>
      ${fs.length > 1 ? `<ol class="small filelist">${fs.map(f => `<li>${esc(f.name)} · ${f.pages} pages</li>`).join('')}</ol>` : ''}`
      : '<p class="small">Scan the stack 2-sided to PDF, then load it here. If the copier made several files, pick them all at once (hold Ctrl, or Cmd on a Mac). They are read in file-name order as one stack. Everything is read on this computer.</p>'}
    ${(p.scanNotes || []).map(t => `<p class="small">${esc(t)}</p>`).join('')}
    ${skipped}
    ${flags.length ? '<p class="flag">' + flags.map(esc).join('<br>') + '</p>' : sc && !skipped ? '<p class="small">Every page found and in order.</p>' : ''}
    <div id="fixArea"></div>`;
  renderFix();
  renderMatch();
}
document.addEventListener('change', e => {
  const id = e.target.id; if (id !== 'scanFile' && id !== 'scanAdd') return;
  const p = period(), picked = [...e.target.files].filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'); e.target.value = '';
  if (!picked.length) return;
  let files = picked;
  if (id === 'scanAdd') {
    const have = FILES[p.id] || [], sig = f => f.name + '|' + f.size, old = new Set(have.map(sig));
    const added = picked.filter(f => !old.has(sig(f)));
    if (!added.length) { toast('Those files are already in this stack.'); return; }
    files = have.concat(added);
  }
  processScan(p, files.slice().sort(byName));
});

// read one aligned page into a paper: name crop, bubbles, answer crops, handwriting jobs
function addPageTo(key, cur, curImg, pi, r, jobs) {
      if (r.page === key.nameBox.page) { const [x0, y0, x1, y1] = key.nameBox.box; curImg.name = Vision.crop(r.canvas, key, [x0 - 34, y0 - 2, x1 + 40, y1 + 12]); }
      const blankQ = n => ((cur.ocr = cur.ocr || { q: {} }).q[n] = { blank: true });
      if (r.page === key.nameBox.page) { const [x0, y0, x1, y1] = key.nameBox.box, pr = Vision.prep(r.G, key, [x0 + 4, y0, x1, y1], { t: 10, b: 6, l: 0, r: 0 });
        if (pr.ink) jobs.push({ pi, kind: 'name', url: pr.url }); }
      for (const q of key.questions.filter(q => q.page === r.page)) {
        curImg.q[q.n] = Vision.crop(r.canvas, key, q.inline ? [q.box[0] - 6, q.box[1] - 8, q.box[2] + 6, q.box[3] + 5] : q.box);
        if (q.type === 'mc') cur.reads[q.n] = Vision.readBubbles(r.G, key, q);
        if (q.type === 'fill') { const [x0, y0, x1, y1] = q.box, pr = q.inline ? Vision.prep(r.G, key, [x0 + 2, y0 + 3, x1 - 2, y1], { t: 6, b: 6, l: 3, r: 3 }) : Vision.prep(r.G, key, [x0 + 10, y0, x1 - 5, y1], { t: 6, b: 9, l: 0, r: 8 });
          if (pr.ink) jobs.push({ pi, kind: 'fill', n: q.n, url: pr.url }); else blankQ(q.n); }
        if (q.type === 'written') {
          const [x0, y0, x1, y1] = q.box, LH = 0.31 * 72, nl = Math.max(1, Math.round((y1 - y0 - 0.12 * 72) / LH)), mine = [];
          for (let l = 0; l < nl; l++) { const top = y1 - l * LH, pr = Vision.prep(r.G, key, [x0 + 3, top - LH, x1 - 3, top], { t: 8, b: 8, l: 0, r: 0 });
            if (pr.ink) mine.push({ pi, kind: 'line', n: q.n, line: l, url: pr.url }); }
          if (!mine.length) blankQ(q.n); else if (S.readWritten) { mine[mine.length - 1].last = true; jobs.push(...mine); }
        }
      }
}
// flags about missing pages, from the pages a paper has
function pageFlags(pages, total) {
  const miss = []; for (let n = 1; n <= total; n++) if (!pages.includes(n)) miss.push(n);
  return miss.length ? [`missing page${miss.length > 1 ? 's' : ''} ${miss.join(', ')}`] : [];
}
// alignments of nearby pages on the same side of the sheet (closest first), to borrow for a page whose marks can't be read
function nearbyMs(scanMap, idx, page) {
  return scanMap.map((m, j) => m && m.page % 2 === page % 2 ? { M: m.M, d: Math.abs(j + 1 - idx) } : null).filter(Boolean).sort((a, b) => a.d - b.d).slice(0, 4).map(x => x.M);
}
// read a page we already know (worksheet page `page`): its own corners first, then borrowed alignments
async function readKnown(pdf, idx, key, page, scanMap) {
  const pg = await pdf.getPage(idx);
  const r = await Vision.processPage(pg, key, { page });
  if (!r.error) return r;
  const Ms = nearbyMs(scanMap, idx, page);
  return Ms.length ? Vision.processPage(pg, key, { page, Ms }) : r;
}
async function processScan(p, files, mode = 'position', opened = null) {
  if (ui.busy && mode === 'position') return; ui.busy = true; renderScans();
  const key = S.key, N = key.pageCount, imgs = [], papers = [], scanFlags = [], jobs = [], notes = [];
  try {
    let pdf = opened;
    if (!pdf) {
      try { pdf = await openStack(files); }
      catch (err) { console.error(err); toast('Could not open one of those PDFs.'); ui.busy = false; render(); return; }
    }
    const n = pdf.numPages, scanMap = new Array(n).fill(null);
    // Position mode: the stack goes through in order, so PDF page i is worksheet page ((i-1) % N) + 1 of paper floor((i-1) / N).
    // The page-ID marks only double-check it. If they disagree, the stack isn't in order: read again by the ID marks.
    if (mode === 'position' && n % N !== 0) mode = 'id';
    const retry = [], sheets = N > 1 && n % 2 === 0, other = pg => pg % 2 ? pg + 1 : pg - 1;
    let cur = null, curImg = null, sheet = null, lastSheet = 0;
    for (let i = 1; i <= n; i++) {
      const pt = $('#progText'), pb = $('#progBar');
      if (pt) pt.textContent = `Reading page ${i} of ${n}…`; if (pb) pb.style.width = (i / n * 100) + '%';
      const r = await Vision.processPage(await pdf.getPage(i), key);
      if (mode === 'position') {
        const pi = Math.floor((i - 1) / N), exp = (i - 1) % N + 1;
        if (!papers[pi]) { papers[pi] = { pages: [], reads: {}, student: null, flags: [] }; imgs[pi] = { name: null, q: {} }; }
        if (r.error) {
          if (r.reason === 'other') scanFlags.push({ idx: i, msg: r.error });
          else retry.push({ i, pi, exp });
          continue;
        }
        if (r.page !== exp) { ui.busy = false; return processScan(p, files, 'id', pdf); }   // not in stack order
        papers[pi].pages.push(exp); scanMap[i - 1] = { pi, page: exp, M: r.M };
        addPageTo(key, papers[pi], imgs[pi], pi, r, jobs);
      } else if (sheets) {
        // by sheet: both sides of one sheet always belong to the same paper, whichever side came first
        if (i % 2 === 1) sheet = { pi: null, first: null, pending: null };
        if (r.error) {
          if (r.reason === 'other') { scanFlags.push({ idx: i, msg: r.error }); continue; }
          if (sheet.pi !== null) retry.push({ i, pi: sheet.pi, exp: other(sheet.first) });
          else if (i % 2 === 1) sheet.pending = i;
          else scanFlags.push({ idx: i, msg: 'Neither side of this sheet could be read' }), sheet.pending && scanFlags.push({ idx: sheet.pending, msg: 'Neither side of this sheet could be read' });
          continue;
        }
        const sh = Math.ceil(r.page / 2);
        if (sheet.pi === null) {
          if (!cur || sh === 1 || sh <= lastSheet) { cur = { pages: [], reads: {}, student: null, flags: [] }; curImg = { name: null, q: {} }; papers.push(cur); imgs.push(curImg); }
          lastSheet = sh; sheet.pi = papers.length - 1; sheet.first = r.page;
          if (sheet.pending) retry.push({ i: sheet.pending, pi: sheet.pi, exp: other(r.page) });
        }
        const pp = papers[sheet.pi];
        if (pp.pages.includes(r.page)) { scanFlags.push({ idx: i, msg: `This is a second copy of worksheet page ${r.page} for the same paper` }); continue; }
        pp.pages.push(r.page); pp.pages.sort((a, b) => a - b);
        scanMap[i - 1] = { pi: sheet.pi, page: r.page, M: r.M };
        addPageTo(key, pp, imgs[sheet.pi], sheet.pi, r, jobs);
      } else {
        if (r.error) { scanFlags.push({ idx: i, msg: r.error }); continue; }
        if (r.page === 1 || !cur || r.page <= cur.pages[cur.pages.length - 1]) {
          cur = { pages: [], reads: {}, student: null, flags: [] }; curImg = { name: null, q: {} };
          papers.push(cur); imgs.push(curImg);
        }
        cur.pages.push(r.page);
        scanMap[i - 1] = { pi: papers.length - 1, page: r.page, M: r.M };
        addPageTo(key, cur, curImg, papers.length - 1, r, jobs);
      }
      await new Promise(res => setTimeout(res, 0));
    }
    // pages whose own marks couldn't be read: their place in the stack says which page they are
    let fixed = 0;
    for (const t of retry) {
      const r = await readKnown(pdf, t.i, key, t.exp, scanMap);
      if (r.error) { scanFlags.push({ idx: t.i, msg: 'Could not line this page up' }); continue; }
      fixed++; if (r.borrowed) (papers[t.pi].borrowed = papers[t.pi].borrowed || []).push(t.exp);
      papers[t.pi].pages.push(t.exp); papers[t.pi].pages.sort((a, b) => a - b);
      scanMap[t.i - 1] = { pi: t.pi, page: t.exp, M: r.M };
      addPageTo(key, papers[t.pi], imgs[t.pi], t.pi, r, jobs);
    }
    const nb = papers.reduce((a, pp) => a + (pp.borrowed?.length || 0), 0);
    if (fixed) notes.push(`${fixed} page${fixed > 1 ? 's' : ''} had hard-to-read ID marks and ${fixed > 1 ? 'were' : 'was'} read from ${fixed > 1 ? 'their' : 'its'} place in the stack.` +
      (nb ? ` ${nb === 1 ? 'One was' : nb + ' were'} hard to line up, so ${nb === 1 ? 'its' : 'their'} multiple-choice answers are marked yellow for you to check.` : ' Nothing for you to do.'));
    if (mode === 'id') notes.push('Some sheets were not in the usual order (for example, a sheet went through face-down), so each sheet was placed by its ID marks.');
    papers.forEach(pp => pp.flags = pageFlags(pp.pages, N));
    // keep names, readings and grades for any paper whose scanned pages were already loaded (a reload, or more files added)
    const scan = { files: files.map((f, k) => ({ name: f.name, size: f.size, pages: pdf.docs[k].numPages })), pages: n };
    scan.file = scan.files[0].name;
    const oldKeys = srcKeys(p.scan), oldOf = {};
    (p.scanMap || []).forEach((m, i) => { if (m && oldKeys[i] && p.papers?.[m.pi]) oldOf[oldKeys[i]] = m.pi; });
    const newKeys = srcKeys(scan), used = new Set(), link = {};
    papers.forEach((pp, pi) => {
      const votes = {}; scanMap.forEach((m, i) => { if (m && m.pi === pi && oldOf[newKeys[i]] !== undefined) votes[oldOf[newKeys[i]]] = (votes[oldOf[newKeys[i]]] || 0) + 1; });
      const best = Object.keys(votes).map(Number).filter(o => !used.has(o)).sort((a, b) => votes[b] - votes[a])[0];
      if (best !== undefined) { used.add(best); link[pi] = best; }
    });
    const kept = {}, pre = p.id + '|';
    Object.entries(link).forEach(([pi, o]) => {
      const op = p.papers[o]; papers[pi].student = op.student; if (op.ocr) papers[pi].ocr = op.ocr;
      Object.keys(S.grades).forEach(k => { if (k.startsWith(pre + o + '|')) kept[pre + pi + k.slice((pre + o).length)] = S.grades[k]; });
    });
    Object.keys(S.grades).forEach(k => { if (k.startsWith(pre)) delete S.grades[k]; });
    Object.assign(S.grades, kept);
    const restored = Object.keys(link).length;
    FILES[p.id] = files;
    p.papers = papers; p.scanFlags = []; p.skipped = scanFlags; p.scanNotes = notes; ui.fix = null; p.scanMap = scanMap; p.scan = scan;
    IMG[p.id] = imgs; PDFS[p.id] = pdf;
    // handwriting jobs: skip anything already read (a reloaded scan keeps its readings)
    const order = { name: 0, fill: 1, line: 2 };
    OCR.jobs[p.id] = jobs.filter(j => { const o = papers[j.pi].ocr; return !(o && (j.kind === 'name' ? o.name !== undefined : o.q?.[j.n] !== undefined)); }).sort((x, y) => order[x.kind] - order[y.kind]);
    save(); setTimeout(() => runOCR(p.id), 50);
    toast(`${papers.length} papers read from ${n} pages` + (files.length > 1 ? ` in ${files.length} files` : '') + (restored ? `; names and grades kept for ${restored === papers.length ? 'all of them' : restored}` : ''));
  } catch (err) { console.error(err); toast('Could not read that PDF.'); }
  ui.busy = false; render();
}

function guessFor(p, idx) {   // which paper and page a skipped PDF page probably is, from its neighbours
  const map = p.scanMap || [], prev = map.slice(0, idx - 1).reverse().find(Boolean), next = map.slice(idx).find(Boolean), N = S.key.pageCount;
  if (prev && next && prev.pi === next.pi) return { paper: prev.pi, page: prev.page + 1 };
  if (next && next.page > 1 && !(p.papers[next.pi].pages.includes(next.page - 1))) return { paper: next.pi, page: next.page - 1 };
  if (prev && prev.page < N) return { paper: prev.pi, page: prev.page + 1 };
  return { paper: 'new', page: 1 };
}
// the paper closest in the stack to this PDF page that is missing worksheet page pg (null if none)
function nearestFree(p, idx, pg) {
  const near = (p.scanMap || []).slice(0, idx - 1).reverse().find(Boolean)?.pi ?? 0;
  const free = p.papers.map((x, i) => i).filter(i => !p.papers[i].pages.includes(pg)).sort((a, b) => Math.abs(a - near) - Math.abs(b - near));
  return free.length ? free[0] : null;
}
function fixGuess(p, idx) {
  const g = guessFor(p, idx);
  if (g.paper !== 'new' && !p.papers[g.paper].pages.includes(g.page)) return g;
  return { paper: nearestFree(p, idx, g.page), page: g.page };
}
async function openFix(idx) {
  const p = period(); if (!PDFS[p.id]) return;
  const g = fixGuess(p, idx);
  ui.fix = { idx, paper: g.paper, page: g.page, clicks: [], msg: '', img: await Vision.pageImage(await PDFS[p.id].getPage(idx)) };
  renderScans(); $('#fixArea')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
function renderFix() {
  const box = $('#fixArea'), f = ui.fix, p = period(); if (!box) return;
  if (!f || !p?.papers) { box.innerHTML = ''; return; }
  const pg = f.page, lab = i => `Paper ${i + 1} · ${p.papers[i].student ? esc(studentName(p, i)) : 'no name matched yet'}`;
  const free = p.papers.map((x, i) => i).filter(i => !p.papers[i].pages.includes(pg)), full = p.papers.map((x, i) => i).filter(i => p.papers[i].pages.includes(pg));
  if (f.paper !== 'new' && !free.includes(f.paper)) f.paper = nearestFree(p, f.idx, pg);
  const opt = (i, dis) => `<option value="${i}"${f.paper === i ? ' selected' : ''}${dis ? ' disabled' : ''}>${lab(i)}</option>`;
  const opts = (f.paper === null ? '<option value="" selected disabled>Choose a paper…</option>' : '') + (free.length ? `<optgroup label="Missing page ${pg}">${free.map(i => opt(i)).join('')}</optgroup>` : '')
    + `<optgroup label="Other"><option value="new"${f.paper === 'new' ? ' selected' : ''}>A paper that isn't listed (none of its pages were read)</option></optgroup>`
    + (full.length ? `<optgroup label="Already have page ${pg}">${full.map(i => opt(i, true)).join('')}</optgroup>` : '');
  box.innerHTML = `<div class="fixbox"><h3>Which paper is ${esc(where(p, f.idx))} from?</h3>
    <p class="small">This page was skipped when the scan was read. Look at the page below, choose which worksheet page it is and whose paper it belongs to, then press <b>Use this page</b>.</p>
    <div class="row"><label class="small">1. Worksheet page <select id="fixPage">${Array.from({ length: S.key.pageCount }, (_, i) => `<option${pg === i + 1 ? ' selected' : ''}>${i + 1}</option>`).join('')}</select></label>
      <label class="small">2. Whose paper <select id="fixPaper">${opts}</select></label></div>
    ${free.length ? `<p class="small">${free.length === 1 ? 'Only one paper is' : free.length + ' papers are'} missing page ${pg}${free.length === 1 ? ', so it is picked for you' : '; the closest one in the stack is picked'}.</p>`
      : `<p class="flag">Every paper already has a page ${pg}. That usually means a sheet went through the scanner face-down, so its back was attached to the wrong paper. Check the flags above for a paper missing a page, or turn that sheet over and scan the stack again.</p>`}
    ${f.msg ? `<p class="flag">${esc(f.msg)}</p>` : ''}
    <div class="row"><button class="btn main" id="fixGo">Use this page</button><button class="btn" id="fixCancel">Cancel</button></div>
    <div class="fixpic"><canvas id="fixCanvas"></canvas></div></div>`;
  const c = $('#fixCanvas'); c.width = f.img.width; c.height = f.img.height;
  const x = c.getContext('2d'); x.drawImage(f.img, 0, 0);

}
async function applyFix() {
  const p = period(), f = ui.fix, key = S.key; if (!f) return;
  const page = f.page, paper = f.paper;
  if (paper === null) { f.msg = 'Choose whose paper this page is from first.'; return renderFix(); }
  if (paper !== 'new' && p.papers[paper].pages.includes(page)) { f.msg = `Paper ${paper + 1} already has page ${page}. Pick a different paper or page.`; return renderFix(); }
  f.msg = 'Lining it up…'; renderFix();
  const r = await readKnown(PDFS[p.id], f.idx, key, page, p.scanMap || []);
  if (r.error) { f.msg = 'This page could not be read. Grade this paper by hand, or rescan the sheet.'; return renderFix(); }
  let pi = paper;
  if (paper === 'new') { p.papers.push({ pages: [], reads: {}, student: null, flags: [] }); (IMG[p.id] = IMG[p.id] || []).push({ name: null, q: {} }); pi = p.papers.length - 1; }
  const cur = p.papers[pi], img = (IMG[p.id][pi] = IMG[p.id][pi] || { name: null, q: {} }), jobs = [];
  addPageTo(key, cur, img, pi, r, jobs);
  cur.pages.push(page); cur.pages.sort((a, b) => a - b); cur.flags = pageFlags(cur.pages, key.pageCount);
  p.scanMap[f.idx - 1] = { pi, page, M: r.M };
  p.skipped = (p.skipped || []).filter(s => s.idx !== f.idx); ui.fix = null;
  (OCR.jobs[p.id] = OCR.jobs[p.id] || []).push(...jobs);
  save(); render(); toast(`${where(p, f.idx)} added to paper ${pi + 1} as page ${page}`); setTimeout(() => runOCR(p.id), 50);
}
document.addEventListener('click', e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.fixpg) openFix(+t.dataset.fixpg);
  if (t.id === 'fixGo') applyFix();
  if (t.id === 'fixCancel') { ui.fix = null; renderScans(); }
});
document.addEventListener('change', e => {
  if (!ui.fix) return;
  if (e.target.id === 'fixPaper') ui.fix.paper = e.target.value === 'new' ? 'new' : +e.target.value;
  if (e.target.id === 'fixPage') { ui.fix.page = +e.target.value; ui.fix.paper = nearestFree(period(), ui.fix.idx, ui.fix.page); ui.fix.msg = ''; renderFix(); }
});

function renderMatch() {
  const p = period(), area = $('#matchArea');
  if (!p.papers?.length) { area.innerHTML = ''; return; }
  const taken = new Set(p.papers.map(x => x.student).filter(Boolean));
  const unmatched = sortedRoster(p.roster).filter(s => !taken.has(s.id));
  const left = p.papers.filter(x => !x.student).length;
  area.innerHTML = `<div class="card"><div class="row between"><h2>Match names</h2><span class="small">${left ? left + ' papers left to match' : 'Every paper is matched.'}</span></div>
    <p class="small">Type part of the name and press Enter to take the top suggestion. Students with no paper will show as Missing in the report.</p>
    ${unmatched.length ? '<div class="chipset">' + unmatched.map(s => `<span>${esc(showName(s))}</span>`).join('') + '</div>' : ''}
    <div class="mgrid">${p.papers.map((pp, i) => {
      const st = p.roster.find(s => s.id === pp.student), img = IMG[p.id]?.[i]?.name;
      return `<div class="mcard${st ? ' done' : ''}" data-pi="${i}"><div class="small">Paper ${i + 1}${pp.flags.length ? ' · <span class="flag">' + esc(pp.flags.join('; ')) + '</span>' : ''}</div>
        ${img ? `<img alt="Name written on paper ${i + 1}" src="${img}">` : '<p class="small">Reload the scan to see the name.</p>'}
        ${st ? `<div class="row between"><b>${esc(showName(st))}</b><button class="btn" data-unmatch="${i}">Change</button></div>`
             : `<input data-mi="${i}" placeholder="${pp.ocr?.name?.ids?.length ? 'Press Enter to take the first name, or type' : 'Type a name…'}" autocomplete="off"><div class="sugs" data-sugs="${i}">${ocrSugs(p, i, taken)}</div>`}</div>`;
    }).join('')}</div></div>`;
}
function showSugs(i) {
  const p = period(), inp = $(`[data-mi="${i}"]`), box = $(`[data-sugs="${i}"]`); if (!inp || !box) return;
  const taken = new Set(p.papers.map(x => x.student).filter(Boolean));
  if (!inp.value.trim()) { box.innerHTML = ocrSugs(p, i, taken); return; }
  const list = nameMatches(inp.value, p.roster, taken);
  box.innerHTML = list.map(s => `<button data-assign="${i}" data-sid="${esc(s.id)}">${esc(showName(s))}${taken.has(s.id) ? ' (already used)' : ''}</button>`).join('');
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
const studentName = (p, pi) => { const s = p.roster.find(s => s.id === p.papers[pi].student); return s ? showName(s) : 'Paper ' + (pi + 1) + ' (no name matched)'; };
// Answers are shown as groups: identical fill-in readings share one tile; everything else is one paper per tile.
function items() {
  const p = period(), q = Q()[ui.qi], groups = [], byKey = new Map();
  p.papers.forEach((pp, pi) => {
    const e = effective(p.id, pi, q);
    if (!(ui.filter === 'all' || (ui.filter === 'rev' ? e === null : ui.filter === 'ok' ? e > 0 : e === 0))) return;
    const o = q.type === 'fill' && S.group !== false ? pp.ocr?.q?.[q.n] : undefined;
    const t = o && (o.blank ? '(blank)' : o.best || '');
    const g = grade(p.id, pi, q.n), k = t ? normWord(t) + (o.agree || o.blank ? '' : '?') + '|' + (g && g.lvl !== null ? g.lvl : 'x') : null;
    if (k && byKey.has(k)) byKey.get(k).members.push(pi);
    else { const gr = { members: [pi] }; groups.push(gr); if (k) byKey.set(k, gr); }
  });
  return groups;
}
function goQ(n, msg) { ui.lastSel[ui.pid + '|' + ui.qi] = ui.sel; ui.qi = (n + Q().length) % Q().length; ui.sel = ui.lastSel[ui.pid + '|' + ui.qi] || 0; ui.toTop = true; toast(msg || 'Question ' + Q()[ui.qi].n); }
function maybeAdvance() {
  const p = period(), L = Q(); if (!S.auto || p.papers.some((x, pi) => pending(p.id, pi, L[ui.qi]))) return;
  for (let d = 1; d < L.length; d++) { const n = (ui.qi + d) % L.length; if (p.papers.some((x, pi) => pending(p.id, pi, L[n]))) { goQ(n, `Question ${L[ui.qi].n} finished · moving to Question ${L[n].n}`); return; } }
  toast('Every question is graded for ' + p.name);
}
// yellow bands behind the ruled lines where a keyword was found (crop = box + 6 px padding at 150 dpi)
function lineBands(q, lines) {
  const k = 150 / 72, LH = 0.31 * 72, [, y0, , y1] = q.box, H = (y1 - y0) * k + 12;
  return lines.map(l => `<span class="band" style="top:${((l * LH - 2) * k + 6) / H * 100}%;height:${(LH + 5) * k / H * 100}%"></span>`).join('');
}
function highlight(text, hits) {
  let h = esc(text);
  for (const k of hits || []) h = h.replace(new RegExp('(' + esc(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>');
  return h;
}
function renderGrade() {
  const p = period();
  if (!S.key || !p || !p.papers?.length) { $('#rail').innerHTML = ''; $('#qhead').innerHTML = '<p class="empty">Load this period\'s scan in step 2 first.</p>'; $('#counts').innerHTML = ''; $('#tiles').innerHTML = ''; $('#detail').innerHTML = ''; $('#gradeNote').textContent = ''; return; }
  const L = Q(), q = L[ui.qi], imgs = IMG[p.id];
  $('#gradeNote').textContent = `${p.papers.length} papers` + (imgs ? '' : ' · reload the scan in step 2 to see answers') + (OCR.busy === p.id ? ' · reading handwriting…' : '');
  $('#auto').checked = S.auto;
  $('#rail').innerHTML = L.map((x, i) => { const n = p.papers.filter((pp, pi) => pending(p.id, pi, x)).length;
    return `<button class="qb" data-q="${i}" aria-current="${i === ui.qi}"><span class="qn">${x.n}</span><span class="t">${typeName(x)}</span><span class="pend${n ? '' : ' done'}">${n || '✓'}</span></button>`; }).join('');
  let ans = q.type === 'mc' ? `Key: <b>${esc(q.answer)}</b> · ${esc(q.options?.['ABCD'.indexOf(q.answer)] || '')}` : q.type === 'fill' ? `Accepted: <b>${esc(q.accept.join(', '))}</b>` : 'Look for: ' + q.keywords.map(k => `<span class="kw">${esc(k)}</span>`).join('');
  $('#qhead').innerHTML = `<div class="meta"><span>Question <b>${q.n}</b> of ${L.length}</span><span><b>${f2(q.pts)}</b> points</span><span>${typeName(q)}</span></div><h2>${esc(q.stem || '')}</h2><div class="meta">${ans}</div>`;
  const c = { rev: 0, ok: 0, bad: 0 };
  p.papers.forEach((pp, pi) => { const e = effective(p.id, pi, q); if (e === null) c.rev++; else if (e > 0) c.ok++; else c.bad++; });
  const ch = (k, label, col, n) => `<button class="chip" data-f="${k}" aria-pressed="${ui.filter === k}">${col ? `<span class="dot" style="background:var(${col})"></span>` : ''}${label} · ${n}</button>`;
  $('#counts').innerHTML = ch('all', 'All papers', null, p.papers.length) + ch('rev', 'Needs you', '--rev', c.rev) + ch('ok', 'Credit', '--ok', c.ok) + ch('bad', 'No credit', '--bad', c.bad) +
    (q.type === 'mc' ? '<button class="chip" id="acceptAll">Accept all bubble readings</button>' : '') +
    (q.type === 'fill' && p.papers.some(x => x.ocr?.q?.[q.n] !== undefined) ? `<button class="chip" id="grp" aria-pressed="${S.group !== false}">Group identical answers</button>` : '');
  const V = items(); if (ui.sel >= V.length) ui.sel = Math.max(0, V.length - 1);
  $('#tiles').className = 'tiles' + (q.type === 'written' ? ' wide' : '');
  $('#tiles').innerHTML = V.length ? V.map((gr, i) => {
    const pi = gr.members[0], g = grade(p.id, pi, q.n), sg = suggestion(q, p.papers[pi]), done = g && g.lvl !== null;
    const lvl = done ? g.lvl : sg?.lvl, col = done ? (lvl === 1 ? 'green' : lvl === 0 ? 'red' : 'yellow') : sg ? sg.c : 'yellow';
    const img = imgs?.[pi]?.q[q.n], n = gr.members.length;
    const foot = done ? `<span class="badge ${LV[lvl][1]}">${LV[lvl][0]} · ${f2(q.pts * lvl)}</span>` : sg ? `<span class="sugg ${sg.c}">${esc(sg.why)}</span>` : '<span class="sugg">Needs your score</span>';
    const bands = q.type === 'written' && sg?.hitLines?.length ? lineBands(q, sg.hitLines) : '';
    return `<div class="tile ${col}${i === ui.sel ? ' sel' : ''}" tabindex="0" data-i="${i}">${n > 1 ? `<span class="x">×${n}</span>` : ''}<div class="who">${n > 1 ? n + ' students' : esc(studentName(p, pi))}</div>
      ${img ? `<div class="hw"><img alt="Answer to question ${q.n}" src="${img}">${bands}</div>` : '<p class="small">Scan not loaded</p>'}
      <div class="foot">${foot}${commentsOf(g).length ? `<span class="cm">${commentsOf(g).length} comment${commentsOf(g).length > 1 ? 's' : ''}</span>` : ''}</div></div>`;
  }).join('') : `<p class="empty">Nothing in this pile.${ui.filter === 'rev' ? ' Every answer on this question is settled.' : ''}</p>`;
  renderDetail();
}
function renderDetail() {
  const p = period(), q = Q()[ui.qi], gr = items()[ui.sel];
  if (!gr) { $('#detail').innerHTML = '<h3>Nothing selected</h3>'; return; }
  const pi = gr.members[0], g = grade(p.id, pi, q.n), sg = suggestion(q, p.papers[pi]), lvl = g ? g.lvl : null;
  const who = gr.members.length > 1 ? `${gr.members.length} students: ` + gr.members.map(x => studentName(p, x)).join(', ') : studentName(p, pi);
  const fix = '';
  $('#detail').innerHTML = `<h3 style="color:var(--ink)">${esc(who)}</h3>
    <p class="small">${sg ? (q.type === 'mc' ? 'Bubble reading: ' : 'Suggestion: ' + LV[sg.lvl][0] + '. ') + esc(sg.why) : 'No automatic reading for this question yet.'}</p>
    <div class="lv">${[1, 0.5, 0].map(v => `<button data-l="${v}" class="${lvl === v ? 'on' : ''}">${LV[v][0]}<br><span class="small">${f2(q.pts * v)}</span></button>`).join('')}</div>
    ${q.type === 'written' ? '<button class="btn" id="nc" style="width:100%">Not complete sentences <kbd>C</kbd></button>' : ''}${fix}
    <h3 style="margin-top:12px">Comments on this answer</h3>
    <div class="cbank">${S.comments.map((c, i) => `<button data-c="${i}" class="${g?.cm.includes(c) ? 'on' : ''}">${i < 6 ? `<kbd>${i + 1}</kbd>` : '<span class="kpad"></span>'}<b class="ccode">${esc(codeFor(c))}</b><span>${esc(c)}</span></button>`).join('')}
      ${(g?.cm || []).filter(c => !S.comments.includes(c)).map(c => `<button data-ct="${esc(c)}" class="on" title="No longer in your list. Click to remove."><span class="kpad"></span><b class="ccode">${esc(codeFor(c))}</b><span>${esc(c)}</span></button>`).join('')}</div>
    <button class="btn" id="editBank" style="width:100%">${ui.editBank ? 'Done editing the list' : 'Edit comment list'}</button>
    ${ui.editBank ? `<textarea id="commentsBox" rows="7">${esc(bankText())}</textarea>
      <p class="small">One per line: <b>code = comment</b> (codes up to 4 letters). The code prints in the margin; the full comment prints at the bottom of the page. The first six get number keys; comment 1 is the one the C key adds.</p>` : ''}
    <label class="small" for="ownC" style="display:block;margin-top:10px">Your own comment${gr.members.length > 1 ? ` (goes to all ${gr.members.length} papers)` : ''}</label>
    <input id="ownC" maxlength="60" autocomplete="off" value="${esc(g?.own || '')}" placeholder="Type a comment for this answer">
    <div class="row between"><span class="small" id="ownCount">${(g?.own || '').length} / 60</span><button class="btn" id="ownSave"${g?.own ? '' : ' disabled'}>Save to list</button></div>
    <div class="lanepv" id="ownPv">${lanePreview(g?.own || '', q, g)}</div>
    <h3 style="margin-top:12px">Overall note for the paper</h3>
    ${gr.members.length > 1 ? '<p class="small">Select one paper to add a note.</p>' : `<input id="paperNote" maxlength="70" autocomplete="off" value="${esc(noteOf(p.id, pi))}" placeholder="e.g. Great improvement!">
      <p class="small"><span id="noteCount">${noteOf(p.id, pi).length} / 70</span> · Prints across the top of page 1, above the Name line.</p>`}`;
}
// how a custom comment wraps in the teacher lane (Helvetica 6 pt in a lane about 0.6" wide)
function lanePreview(t, q, g) {
  if (!t || !S.key) return '';
  const [x0, x1] = S.key.teacherLane, w = x1 - x0 - 6, c = lanePreview.c || (lanePreview.c = document.createElement('canvas').getContext('2d'));
  c.font = '6px Helvetica, Arial, sans-serif'; const lines = []; let line = '';
  for (const word of t.split(' ')) { const s = line ? line + ' ' + word : word; if (c.measureText(s).width > w && line) { lines.push(line); line = word; } else line = s; }
  if (line) lines.push(line);
  const room = q ? PrintBack.laneRoom(S.key, q.n) : null;
  if (room === null) return '<span class="small">In the margin, if it fits (if not, a * and the full comment at the bottom of the page):</span>' + lines.map(l => `<div>${esc(l)}</div>`).join('');
  const used = ((g?.cm || []).length ? 1 : 0) + (g && g.lvl !== null && g.lvl < 1 && showAns() && ansText(q) ? 1 : 0);
  if (lines.length > room - used) return '<span class="small">Too long for the margin beside this question, so it prints as <b>*</b> there and in full at the bottom of the page.</span>';
  return '<span class="small">Fits in the margin:</span>' + lines.map(l => `<div>${esc(l)}</div>`).join('');
}
const curGroup = () => items()[ui.sel];
function setLevel(lvl) {
  const p = period(), q = Q()[ui.qi], gr = curGroup(); if (!gr) return;
  gr.members.forEach(pi => gset(p.id, pi, q.n).lvl = lvl); if (ui.filter !== 'rev') ui.sel = Math.min(items().length - 1, ui.sel + 1);
  save(); maybeAdvance(); render(); followSel();
}
// after scoring: show the next answer, or jump to the top if we moved to a new question
function followSel() {
  if (ui.tab !== 'grade') return;
  if (ui.toTop) { ui.toTop = false; window.scrollTo({ top: 0 }); return; }
  const s = $('.tile.sel'); if (s) s.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function notComplete() {
  const p = period(), q = Q()[ui.qi], gr = curGroup(); if (!gr || q.type !== 'written') return;
  gr.members.forEach(pi => {
    const g = gset(p.id, pi, q.n), sg = suggestion(q, p.papers[pi]), cur = g.lvl !== null ? g.lvl : sg ? sg.lvl : 1;
    g.lvl = cur === 1 ? 0.5 : 0; if (S.comments[0] && !g.cm.includes(S.comments[0])) g.cm.push(S.comments[0]);
  });
  toast('Dropped one level · comment added'); save(); maybeAdvance(); render(); followSel();
}
function toggleComment(c) {
  const p = period(), q = Q()[ui.qi], gr = curGroup(); if (!gr || !c) return;
  const on = grade(p.id, gr.members[0], q.n)?.cm.includes(c);
  gr.members.forEach(pi => {
    const g = gset(p.id, pi, q.n), at = g.cm.indexOf(c);
    if (on && at >= 0) g.cm.splice(at, 1); else if (!on && at < 0) g.cm.push(c);
    if (g.lvl === null) { const sg = suggestion(q, p.papers[pi]); if (sg) g.lvl = sg.lvl; }
  });
  save(); render();
}
document.addEventListener('keydown', e => {
  if (ui.tab !== 'grade' || e.target.matches('input,select,textarea') || e.metaKey || e.ctrlKey || e.altKey || !period()?.papers?.length) return;
  const k = e.key, V = items(), p = period(), q = Q()[ui.qi];
  if (k === 'ArrowRight') ui.sel = Math.min(V.length - 1, ui.sel + 1);
  else if (k === 'ArrowLeft') ui.sel = Math.max(0, ui.sel - 1);
  else if (k === 'ArrowDown') goQ(ui.qi + 1);
  else if (k === 'ArrowUp') goQ(ui.qi - 1);
  else if (k === 'Enter') { const gr = V[ui.sel], sg = gr && suggestion(q, p.papers[gr.members[0]]); if (sg) { e.preventDefault(); setLevel(sg.lvl); } return; }
  else if (/^[fhn]$/i.test(k)) { e.preventDefault(); setLevel({ f: 1, h: 0.5, n: 0 }[k.toLowerCase()]); return; }
  else if (/^c$/i.test(k)) { e.preventDefault(); notComplete(); return; }
  else if (/^[1-6]$/.test(k)) { e.preventDefault(); toggleComment(S.comments[+k - 1]); return; }
  else return;
  e.preventDefault(); render();
  const s = $('.tile.sel'); if (s) { s.focus({ preventScroll: true }); if (!ui.toTop) s.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  if (ui.toTop) { ui.toTop = false; window.scrollTo({ top: 0 }); }
});

/* ---------------- report ---------------- */
function renderReport() {
  const p = period();
  if (!S.key || !p) { $('#repTitle').textContent = 'Gradebook report'; $('#repNote').textContent = 'Load a key and add a period first.'; $('#repBody').innerHTML = ''; $('#qa').innerHTML = ''; renderScale(); return; }
  const tp = totPts(), papers = p.papers || [];
  $('#repTitle').textContent = p.name + ' · ' + SORT_LABEL[S.nameSort];
  const unmatched = papers.filter(x => !x.student).length;
  const waiting = papers.filter((x, pi) => Q().some(q => pending(p.id, pi, q))).length;
  $('#repNote').textContent = [unmatched ? `${unmatched} paper${unmatched > 1 ? 's are' : ' is'} not matched to a name yet (step 2).` : '',
    isTest() ? `Test: scores below 60% are marked Retake (${retakeText()}).` : 'Regular assignment: scores below 50% are recorded as 50% F (the earned score shows underneath).',
    waiting ? `${waiting} paper${waiting > 1 ? 's have' : ' has'} answers still waiting for you; unscored answers count as 0 for now.` : papers.length ? 'Every paper is fully graded. Type straight down the column.' : 'No scan loaded for this period yet.'].filter(Boolean).join(' ');
  $('#repBody').innerHTML = sortedRoster(p.roster).map(s => {
    const pi = papers.findIndex(x => x.student === s.id);
    if (pi < 0) return `<tr class="miss"><td>${esc(showName(s))}</td><td class="n">—</td><td class="n">—</td><td>—</td><td><span class="st m">Missing</span></td></tr>`;
    const fs = finalScore(p.id, pi), n = Q().filter(q => pending(p.id, pi, q)).length;
    return `<tr><td>${esc(showName(s))}</td><td class="n">${f2(fs.pts)} / ${f2(tp)}${fs.floored ? `<div class="small">earned ${f2(fs.raw)}</div>` : ''}</td><td class="n">${fs.pc.toFixed(1)}</td><td><b>${fs.letter}</b></td><td>${n ? `<span class="st p">${n} to review</span>` : '<span class="st r">Ready</span>'}${fs.retake ? ' <span class="st m">Retake</span>' : ''}</td></tr>`;
  }).join('');
  $('#qa').innerHTML = Q().map(q => {
    const v = papers.map((x, pi) => effective(p.id, pi, q)).filter(x => x !== null);
    const r = v.length ? v.reduce((a, b) => a + b, 0) / v.length * 100 : null;
    return `<span>Q${q.n}</span><div class="tr"><div class="fl${r !== null && r < 60 ? ' lo' : ''}" style="width:${r ?? 0}%"></div></div><span class="r">${r === null ? '—' : r.toFixed(0) + '%'}</span>`;
  }).join('');
  renderScale();
}
const today = () => new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
// what one paper earned, question by question
function paperSummary(p, pi) {
  const fs = finalScore(p.id, pi), missed = [], half = [], comments = []; let waiting = 0;
  const marks = Q().map(q => {
    const lvl = effective(p.id, pi, q);
    if (lvl === null) waiting++; else if (lvl === 0) missed.push({ n: q.n, ans: ansText(q) }); else if (lvl === 0.5) half.push({ n: q.n, ans: ansText(q) });
    commentsOf(grade(p.id, pi, q.n)).forEach(t => comments.push({ n: q.n, text: t }));
    return lvl;
  });
  return { pts: f2(fs.pts), pc: fs.pc.toFixed(1), letter: fs.letter, earned: fs.floored ? f2(fs.raw) : '', retake: fs.retake ? retakeText() : '',
    marks, missed, half, comments, pending: waiting, note: noteOf(p.id, pi) };
}
function reportFor(p) {
  const papers = p.papers || [], rows = [];
  for (const s of sortedRoster(p.roster)) {
    const pi = papers.findIndex(x => x.student === s.id);
    if (pi < 0) { rows.push({ name: showName(s), missing: true }); continue; }
    const r = paperSummary(p, pi); rows.push({ ...r, name: showName(s), missed: r.missed.map(m => m.n), half: r.half.map(m => m.n) });
  }
  papers.forEach((x, pi) => { if (!x.student) { const r = paperSummary(p, pi); rows.push({ ...r, name: `Paper ${pi + 1} (no name matched)`, missed: r.missed.map(m => m.n), half: r.half.map(m => m.n) }); } });
  const classPct = Q().map(q => { const v = papers.map((x, pi) => effective(p.id, pi, q)).filter(x => x !== null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 100) : null; });
  return { name: p.name, rows, classPct: papers.length ? classPct : [] };
}
async function downloadReport(all) {
  const list = all ? S.periods.filter(p => p.roster.length) : [period()];
  if (!S.key || !list[0]) return toast('Load a key and add a period first.');
  try {
    const bytes = await Reports.classReport({ title: S.key.title, date: today(), sortLabel: 'names ' + SORT_LABEL[S.nameSort], questions: Q().map(q => q.n), total: f2(totPts()), periods: list.map(reportFor) });
    download(bytes, `${all ? 'All periods' : list[0].name} - report - ${S.key.title}.pdf`, 'application/pdf'); toast('Report saved to your downloads');
  } catch (err) { console.error(err); toast('Could not make the report.'); }
}
async function downloadSlips() {
  const p = period(); if (!S.key || !p?.papers?.length) return toast('Load this period\'s scan first.');
  const short = (p.name.match(/\d+/) || [p.name.slice(0, 3)])[0];
  let order = p.papers.map((x, pi) => pi);
  if (S.slipOrder === 'name') { const rank = new Map(sortedRoster(p.roster).map((s, i) => [s.id, i])); order.sort((a, b) => (rank.get(p.papers[a].student) ?? 1e9) - (rank.get(p.papers[b].student) ?? 1e9) || a - b); }
  const slips = order.map(pi => { const st = p.roster.find(s => s.id === p.papers[pi].student), r = paperSummary(p, pi);
    return { ...r, name: st ? showName(st) : `Paper ${pi + 1}`, tag: `P${short} #${String(pi + 1).padStart(2, '0')}`, title: `${S.key.title}  ·  ${p.name}`, score: r.pts, total: f2(totPts()) }; });
  try { download(await Reports.gradeSlips(slips, showAns()), `${p.name} - grade slips - ${S.key.title}.pdf`, 'application/pdf'); toast('Grade slips saved to your downloads'); }
  catch (err) { console.error(err); toast('Could not make the grade slips.'); }
}
document.addEventListener('click', e => {
  const id = e.target.closest('button')?.id;
  if (id === 'repOne') downloadReport(false);
  if (id === 'repAll') downloadReport(true);
  if (id === 'dlSlips') downloadSlips();
});
document.addEventListener('change', e => {
  if (e.target.id === 'slipOrder') { S.slipOrder = e.target.value; save(); }
  if (e.target.id === 'showAns' && S.key) { S.key.showAns = e.target.checked; save(); renderPrint(); toast(e.target.checked ? 'Correct answers will print on missed questions' : 'Correct answers will not print'); }
});

function renderScale() {
  $('#scale').innerHTML = S.scale.map(([l, m], i) => `<label>${esc(l)}<input type="number" data-sc="${i}" value="${m}"${l === 'F' ? ' disabled' : ''}></label>`).join('');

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
    S = s; if (!S.calib) S.calib = JSON.parse(JSON.stringify(DEF_CALIB)); if (!S.calib2) S.calib2 = JSON.parse(JSON.stringify(DEF_CALIB2)); if (!S.printMode) S.printMode = 'duplex'; if (S.backFirst === undefined) S.backFirst = true; if (!S.nameSort) S.nameSort = 'first'; if (!S.ink) S.ink = '#b8322a'; if (!S.notes) S.notes = { load: '', flip: '' };
if (S.notes.load2 === undefined) S.notes.load2 = 'Face up, right way up, first paper on top';
if (!S.readerModel) S.readerModel = 'standard';
if (S.readWritten === undefined) S.readWritten = true;
if (S.ocrV !== 2) { S.periods.forEach(p => (p.papers || []).forEach(pp => delete pp.ocr)); S.ocrV = 2; }
fixComments();
    Object.keys(IMG).forEach(k => delete IMG[k]); Object.keys(PDFS).forEach(k => delete PDFS[k]); Object.keys(FILES).forEach(k => delete FILES[k]); ui.pid = S.periods[0]?.id || null; ui.qi = 0; ui.sel = 0; save(); render();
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
  if (t.classList.contains('qb')) { goQ(+t.dataset.q); render(); ui.toTop = false; return window.scrollTo({ top: 0 }); }
  if (t.dataset.f) { ui.filter = t.dataset.f; ui.sel = 0; return render(); }
  if (t.id === 'acceptAll') { const p = period(), q = Q()[ui.qi]; p.papers.forEach((pp, pi) => { const g = gset(p.id, pi, q.n), sg = suggestion(q, pp); if (g.lvl === null && sg) g.lvl = sg.lvl; }); toast('Bubble readings accepted'); save(); maybeAdvance(); render(); return followSel(); }
  if (t.classList.contains('tile')) { ui.sel = +t.dataset.i; return renderGrade(); }
  if (t.dataset.l !== undefined) return setLevel(+t.dataset.l);
  if (t.dataset.c !== undefined) return toggleComment(S.comments[+t.dataset.c]);
  if (t.dataset.ct !== undefined) return toggleComment(t.dataset.ct);
  if (t.id === 'editBank') { ui.editBank = !ui.editBank; renderDetail(); if (ui.editBank) $('#commentsBox')?.focus(); return; }
  if (t.id === 'ownSave') { const v = $('#ownC')?.value.trim(); if (v && !S.comments.includes(v)) { S.comments.push(v); ensureCodes(); save(); toast('Added to your comment list'); } else if (v) toast('Already in your list'); return renderDetail(); }
  if (t.id === 'nc') return notComplete();
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'auto') { S.auto = t.checked; return save(); }
  if (t.id === 'commentsBox' || t.id === 'commentsSetup') { if (parseBank(t.value)) save(); return; }
  if (t.id === 'ownC') {
    const p = period(), q = Q()[ui.qi], gr = curGroup(); if (!gr) return; const v = t.value.replace(/\s+/g, ' ').trimStart();
    gr.members.forEach(pi => { const g = gset(p.id, pi, q.n); if (v.trim()) g.own = v.trim(); else delete g.own; });
    $('#ownCount').textContent = v.length + ' / 60'; $('#ownPv').innerHTML = lanePreview(v.trim(), q, grade(p.id, gr.members[0], q.n)); $('#ownSave').disabled = !v.trim(); save(); return;
  }
  if (t.id === 'paperNote') { const p = period(), gr = curGroup(); if (!gr || gr.members.length > 1) return; setNote(p.id, gr.members[0], t.value.trim()); $('#noteCount').textContent = t.value.length + ' / 70'; save(); return; }
  if (t.dataset.sc !== undefined) { const v = parseFloat(t.value); if (!isNaN(v)) { S.scale[+t.dataset.sc][1] = v; save(); renderReport(); } return; }
  if (t.dataset.i === undefined || !S.key) return;
  const q = Q()[+t.dataset.i], k = t.dataset.k;
  if (k === 'pts') { const v = parseFloat(t.value); if (!isNaN(v) && v >= 0) q.pts = v; }
  else if (k === 'answer') q.answer = t.value;
  else if (k === 'accept' || k === 'keywords') q[k] = t.value.split(',').map(x => x.trim()).filter(Boolean);
  else if (k === 'full' || k === 'half') { const v = parseInt(t.value); if (!isNaN(v)) q[k] = v; }
  save(); $('#keyTotal').textContent = 'Total: ' + f2(totPts()) + ' points'; renderHeader();
});
document.addEventListener('change', e => { if (e.target.dataset.k === 'answer') render(); if (e.target.id === 'commentsSetup') { e.target.value = bankText(); return; } if (e.target.id === 'commentsBox') e.target.value = bankText(); if (['ownC', 'paperNote', 'commentsBox'].includes(e.target.id) && ui.tab === 'grade') { const id = e.target.id; setTimeout(() => { if (document.activeElement?.id !== id) renderGrade(); }, 0); } });

/* ---------------- handwriting reading (Phase 3) ---------------- */
const OCR = { busy: null, jobs: {}, done: 0, total: 0 };
function nameScore(text, name) {
  const t = normWord(text).replace(/ /g, ''); if (!t) return 0;
  const parts = normWord(name.replace(',', ' ')).split(' ').filter(Boolean);
  const forms = [parts.join(''), parts.slice().reverse().join(''), parts.length > 1 ? parts.slice(1).concat(parts[0]).join('') : parts.join('')];
  return Math.max(...forms.map(f => 1 - lev(t, f) / Math.max(t.length, f.length)));
}
function ocrSugs(p, i, taken) {
  const ids = p.papers[i].ocr?.name?.ids; if (!ids) return '';
  const free = ids.filter(id => !taken.has(id)), list = (free.length ? free : ids).slice(0, 3);
  return list.map(id => p.roster.find(s => s.id === id)).filter(Boolean)
    .map(s => `<button data-assign="${i}" data-sid="${esc(s.id)}">${esc(showName(s))}${taken.has(s.id) ? ' (already used)' : ''}</button>`).join('');
}
const firstLast = n => n.includes(',') ? n.split(',').slice(1).join(' ').trim() + ' ' + n.split(',')[0].trim() : n;
const caseForms = w => [...new Set([w, w[0].toUpperCase() + w.slice(1).toLowerCase(), w.toLowerCase(), w.toUpperCase()])];
async function pickFrom(url, options) {   // options: [{ key, texts: [...] }] -> ranked [{ key, s }]
  const flat = options.flatMap(o => o.texts.map(t => [o.key, t]));
  try {
    const sc = await Reader.score(url, flat.map(f => f[1])), best = {};
    flat.forEach(([k], i) => { if (best[k] === undefined || sc[i] > best[k]) best[k] = sc[i]; });
    return Object.entries(best).map(([key, s]) => ({ key, s })).sort((a, b) => b.s - a.s);
  } catch (err) {   // fall back to reading freely and comparing spellings
    console.warn('scoring failed, using plain reading', err);
    const t = normWord(await Reader.read(url, 16));
    return options.map(o => ({ key: o.key, s: -Math.min(...o.texts.map(x => lev(t, normWord(x)) / Math.max(1, x.length))) })).sort((a, b) => b.s - a.s);
  }
}
async function runOCR(pid) {
  if (OCR.busy || Reader.status !== 'ready') return;
  const p = period_by(pid), jobs = OCR.jobs[pid]; if (!p || !jobs?.length) return;
  OCR.busy = pid; OCR.done = 0; OCR.total = jobs.length; renderOCRStatus();
  const buf = {}; let last = 0;
  while (jobs.length) {
    const j = jobs.shift(), pp = p.papers[j.pi]; if (!pp) continue;
    pp.ocr = pp.ocr || { q: {} }; pp.ocr.q = pp.ocr.q || {};
    try {
      if (j.kind === 'name') {
        const ranked = await pickFrom(j.url, p.roster.map(s => { const fl = firstLast(s.name); return { key: s.id, texts: [fl, fl.split(' ')[0], fl.toUpperCase()] }; }));
        pp.ocr.name = { ids: ranked.slice(0, 3).map(r => r.key) };
      } else if (j.kind === 'fill') {
        const q = Q().find(x => x.n === j.n), words = [...new Set([...q.accept, ...(q.bank || [])])];
        const ranked = await pickFrom(j.url, words.map(w => ({ key: w, texts: caseForms(w) })));
        const free = await Reader.read(j.url, 12), best = ranked[0].key;
        pp.ocr.q[j.n] = { best, agree: normWord(free) === normWord(best), margin: ranked.length > 1 ? ranked[0].s - ranked[1].s : 1 };
      } else {
        const k = j.pi + '|' + j.n; (buf[k] = buf[k] || {})[j.line] = await Reader.read(j.url, 40);
        if (j.last) pp.ocr.q[j.n] = { lines: buf[k] };
      }
    } catch (err) { console.error(err); }
    OCR.done++;
    if (Date.now() - last > 2500) { last = Date.now(); save(); renderOCRStatus(); if (ui.tab === 'grade') renderGrade(); if (ui.tab === 'scans' && !document.activeElement?.dataset?.mi) renderMatch(); }
    await new Promise(r => setTimeout(r, 0));
  }
  OCR.busy = null; save(); render(); toast('Finished reading handwriting for ' + p.name);
  const next = S.periods.find(x => OCR.jobs[x.id]?.length); if (next) runOCR(next.id);
}
function renderOCRStatus() {
  const r = $('#readerStatus'); if (r) r.textContent = (Reader.MODELS[Reader.choice]?.label.split(' (')[0] || '') + ' reader: ' + (Reader.status === 'ready' ? 'Ready. Handwriting is read automatically when you load a scan.' : Reader.detail);
  $$('input[name=rmodel]').forEach(x => { x.checked = x.value === S.readerModel; x.disabled = Reader.status === 'loading' || !!OCR.busy; });
  const rw = $('#readWritten'); if (rw) rw.checked = S.readWritten;
  $$('.rbtn').forEach(b => b.disabled = Reader.status === 'loading');
  const sv = $('#saveReader'); if (sv) sv.disabled = Reader.status !== 'ready';
  const o = $('#ocrLine'); if (!o) return;
  const p = period(), left = p ? OCR.jobs[p.id]?.length || 0 : 0;
  o.innerHTML = OCR.busy === p?.id ? `Reading handwriting: ${OCR.done} of ${OCR.total} done. You can keep working.` :
    left ? (Reader.status === 'ready' ? `${left} handwriting items waiting. <button class="btn" id="ocrGo">Read now</button>` : `${left} handwriting items will be read once the reader is loaded (Setup).`) : '';
}
Reader.onChange = () => { renderOCRStatus(); if (Reader.status === 'ready') { const p = S.periods.find(x => OCR.jobs[x.id]?.length); if (p) runOCR(p.id); } };
document.addEventListener('click', async e => {
  const id = e.target.closest('button')?.id; if (!id) return;
  if (id === 'dlReader') Reader.start(true);
  if (id === 'saveReader') { try { toast('Packing the reader file…'); download(await Reader.exportFile(), 'Scan and Grade handwriting reader.zip', 'application/zip'); toast('Reader file saved to your downloads'); } catch { toast('Load the reader first.'); } }
  if (id === 'ocrGo') runOCR(ui.pid);
  if (id === 'grp') { S.group = S.group === false; ui.sel = 0; save(); renderGrade(); }
  if (id === 'addAcc') { const q = Q()[ui.qi], gr = curGroup(), t = gr && period().papers[gr.members[0]].ocr?.q?.[q.n]; if (t) { q.accept.push(t.trim()); save(); render(); toast('"' + t.trim() + '" added to the key; papers regraded'); } }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'readerFile') { const f = t.files[0]; t.value = ''; if (f) Reader.importFile(f); }
  if (t.name === 'rmodel') { S.readerModel = t.value; save(); Reader.init(t.value); }
  if (t.id === 'readWritten') { S.readWritten = t.checked; save(); render(); toast(t.checked ? 'Written answers will be read on the next scan you load' : 'Written-answer suggestions are off'); }
});
Reader.onChoice = c => { S.readerModel = c; save(); renderOCRStatus(); };

/* ---------------- print back (Phase 2) ---------------- */
const num = x => String(Math.round(x * 100) / 100);
function markData(p, pi) {
  const fs = finalScore(p.id, pi), marks = {};
  for (const q of Q()) {
    const lvl = effective(p.id, pi, q); if (lvl === null) continue;
    const g = grade(p.id, pi, q.n);
    marks[q.n] = { lvl, ptsText: num((q.pts || 0) * lvl), comments: [...(g?.cm || []).map(t => ({ code: codeFor(t), text: t })), ...(g?.own ? [{ code: null, text: g.own }] : [])], ans: lvl < 1 && showAns() ? ansText(q) : '' };
  }
  const short = (p.name.match(/\d+/) || [p.name.slice(0, 3)])[0];
  return { marks, score: f2(fs.pts), letter: fs.letter, note: noteOf(p.id, pi),
    above: fs.retake ? { s: retakeText(), bold: true } : fs.floored ? { s: `Earned ${f2(fs.raw)} · recorded as 50%`, bold: false } : null, tagFor: page => `P${short} #${String(pi + 1).padStart(2, '0')} pg${page}` };
}
function entryFor(p, m) { if (!m) return null; const d = markData(p, m.pi); return { M: m.M, page: m.page, data: { ...d, tag: d.tagFor(m.page) } }; }
function sheetsFor(p) {
  const map = p.scanMap || [], duplex = S.key.pageCount > 1, sheets = [];
  if (duplex) for (let i = 0; i < map.length; i += 2) sheets.push({ front: entryFor(p, map[i]), back: entryFor(p, map[i + 1]) });
  else map.forEach(m => sheets.push({ front: entryFor(p, m), back: null }));
  return { sheets, duplex };
}
function download(bytes, name, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([bytes], { type }));
  a.download = name.replace(/[^\w\s.()-]/g, ''); document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const cleanName = s => s.replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim();

function renderPrint() {
  const p = period(), box = $('#printMain');
  const one = S.printMode === 'duplex';
  $('#inkSel').value = S.ink; $('#noteLoad').value = (one ? S.notes.load2 : S.notes.load) || ''; $('#noteFlip').value = S.notes.flip || '';
  $$('input[name=pmode]').forEach(x => x.checked = x.value === S.printMode);
  $('#noteLoadLbl').textContent = one ? 'How the stack goes in the main tray' : 'Pass 1: how the stack goes in the main tray';
  $('#flipWrap').hidden = one; $('#holesWrap').hidden = one; $('#holesSet').checked = !!S.holes; $('#swapWrap').hidden = !one; $('#swapSides').checked = !S.backFirst;
  $('#calMode').textContent = one ? 'for one 2-sided job' : 'for two passes';
  $('#calSteps').innerHTML = one ? '<li>Load one blank sheet the way you load worksheets and print both pages as one 2-sided job.</li><li>Scan that sheet 2-sided and load the scan here.</li>'
    : '<li>Print page 1 onto a blank sheet through your normal Pass 1 routine. Flip it your normal way and print page 2 as Pass 2.</li><li>Scan that sheet 2-sided and load the scan here.</li>';
  $('#calibSource').textContent = 'Using: ' + activeCalib().source + (ui.calibNotes ? '. ' + ui.calibNotes : '');
  if (!S.key || !p || !p.papers?.length || !p.scanMap) { box.innerHTML = '<p class="empty">Load this period\'s scan in step 2 first' + (p?.papers?.length && !p.scanMap ? ' (scans loaded before this update need to be loaded again)' : '') + '.</p>'; $('#pvWrap').hidden = true; return; }
  const waiting = p.papers.reduce((a, x, pi) => a + Q().filter(q => pending(p.id, pi, q)).length, 0);
  const unmatched = p.papers.filter(x => !x.student).length, { sheets, duplex } = sheetsFor(p);
  const odd = duplex && p.scanMap.length % 2 ? '<p class="flag">This scan has an odd number of pages, so a page may be missing. Check the stack before printing.</p>' : '';
  const load = one ? S.notes.load2 : S.notes.load;
  const steps = duplex && one ? `
      <li>Keep the stack in the order it was scanned and load it in the main tray. ${load ? '<b>' + esc(load) + '</b>' : ''}</li>
      <li><button class="btn main" id="dlDuplex">Print file (PDF)</button> Print it <b>2-sided, flip on long edge</b>, main tray, <b>Actual size / 100%</b>. Everything comes out in the same order it went in.</li>
      <li>Check the first sheet. If the front's marks landed on the back, tick "Fronts and backs came out swapped" for next time.</li>` : `
      <li>Keep the stack in the order it was scanned. ${load ? '<b>' + esc(load) + '</b>' : ''}${duplex && S.holes ? ' <b>Then turn the stack around (still face up) so the holes are on the right and go in last.</b>' : ''}</li>
      <li><button class="btn main" id="dlPass1">${duplex ? 'Pass 1: fronts' : 'Print file'} (PDF)</button> Print it 1-sided from the main tray at <b>Actual size / 100%</b>.</li>
      ${duplex ? `<li>Without reshuffling, ${S.holes ? '<b>turn the stack back around</b>, then ' : ''}flip the stack. ${S.notes.flip ? '<b>' + esc(S.notes.flip) + '</b>' : ''} Spot-check: the tiny tag at the bottom of each back should show the same paper number (#) as its front.</li>
      <li><button class="btn main" id="dlPass2">Pass 2: backs (PDF)</button> Same settings. Backs come out in reverse order on purpose.</li>` : ''}`;
  box.innerHTML = `<h2>${esc(p.name)}: ${sheets.length} sheets</h2>
    ${waiting ? `<p class="flag">${waiting} answer${waiting > 1 ? 's are' : ' is'} still waiting for a score. Those questions will print with no mark.</p>` : '<p class="small">Every answer is scored.</p>'}
    ${unmatched ? `<p class="small">${unmatched} paper${unmatched > 1 ? 's are' : ' is'} not matched to a name. Marks still print; only the report needs names.</p>` : ''}${odd}
    <ol class="steps">${steps}
    </ol>
    <label class="small check"><input type="checkbox" id="showAns"${showAns() ? ' checked' : ''}> Show the correct answer on missed multiple-choice and fill-in questions <span class="small">(saved for this assignment; turn off for tests)</span></label>
    <div class="row"><button class="btn" id="dlSlips">Grade slips (PDF)</button><select id="slipOrder" aria-label="Slip order"><option value="stack"${S.slipOrder !== 'name' ? ' selected' : ''}>In stack order</option><option value="name"${S.slipOrder === 'name' ? ' selected' : ''}>By name (${SORT_LABEL[S.nameSort].replace('sorted ', '')})</option></select>
      <span class="small">If print-back jams: 4 slips per sheet with each student's score and missed questions, to cut and staple.</span></div>
    <div class="row"><button class="btn" id="dlCopies">Marked digital copies (.zip)</button><span class="small">One PDF per student: the scan with marks on it, for absent students or Google Classroom.${PDFS[p.id] ? '' : ' Reload the scan in step 2 first.'}</span></div>`;
  $('#pvWrap').hidden = !PDFS[p.id];
  if (PDFS[p.id]) drawPreview();
}
let pvChain = Promise.resolve();
function drawPreview() { pvChain = pvChain.then(drawPreviewNow, drawPreviewNow); return pvChain; }
async function drawPreviewNow() {
  const p = period(), map = (p.scanMap || []).filter(Boolean); if (!map.length || !PDFS[p.id]) return;
  ui.pv = Math.max(0, Math.min(map.length - 1, ui.pv || 0));
  const m = map[ui.pv], e = entryFor(p, m), idx = p.scanMap.indexOf(m) + 1;
  $('#pvLabel').textContent = `${studentName(p, m.pi)} · worksheet page ${m.page} (${ui.pv + 1} of ${map.length})`;
  await PrintBack.preview(S.key, PDFS[p.id], { ...e, pdfIndex: idx }, S.ink, $('#pvCanvas'));
}
const activeCalib = () => S.printMode === 'duplex' ? S.calib2 : S.calib;
async function makeDuplex() {
  const p = period(), { sheets } = sheetsFor(p);
  try {
    download(await PrintBack.buildDuplex(S.key, sheets, S.calib2, S.ink, S.backFirst), `${p.name} - print back (2-sided) - ${S.key.title}.pdf`, 'application/pdf');
    toast('Print file saved to your downloads');
  } catch (err) { console.error(err); toast('Could not make the print file.'); }
}
async function makePass(side) {
  const p = period(), { sheets } = sheetsFor(p);
  try {
    const bytes = await PrintBack.buildPass(S.key, sheets, side, S.calib, S.ink, side === 'front' && !!S.holes);
    download(bytes, `${p.name} - ${side === 'front' ? 'Pass 1 fronts' : 'Pass 2 backs'} - ${S.key.title}.pdf`, 'application/pdf');
    toast((side === 'front' ? 'Pass 1' : 'Pass 2') + ' saved to your downloads');
  } catch (err) { console.error(err); toast('Could not make the print file.'); }
}
async function makeCopies() {
  const p = period(), pdf = PDFS[p.id]; if (!pdf) { toast('Load the scan in step 2 first.'); return; }
  toast('Making copies…'); const zip = new JSZip();
  for (let pi = 0; pi < p.papers.length; pi++) {
    const entries = (p.scanMap || []).map((m, i) => m && m.pi === pi ? { ...entryFor(p, m), pdfIndex: i + 1 } : null).filter(Boolean);
    const st = p.roster.find(s => s.id === p.papers[pi].student), who = st ? showName(st) : `Paper ${pi + 1}`;
    const bytes = await PrintBack.digitalCopy(S.key, pdf, entries, S.ink, `${who} - ${S.key.title}`);
    zip.file(cleanName(`${who} - ${S.key.title}`) + '.pdf', bytes);
  }
  download(await zip.generateAsync({ type: 'uint8array' }), `${p.name} - marked copies - ${S.key.title}.zip`, 'application/zip');
  toast('Marked copies saved to your downloads');
}
document.addEventListener('click', async e => {
  const id = e.target.closest('button')?.id; if (!id) return;
  if (id === 'dlPass1') makePass('front');
  if (id === 'dlDuplex') makeDuplex();
  if (id === 'dlPass2') makePass('back');
  if (id === 'dlCopies') makeCopies();
  if (id === 'pvPrev') { ui.pv = (ui.pv || 0) - 1; drawPreview(); }
  if (id === 'pvNext') { ui.pv = (ui.pv || 0) + 1; drawPreview(); }
  if (id === 'calSheet') { const one = S.printMode === 'duplex';
    download(await PrintBack.calibrationSheet(one && S.backFirst ? ['back', 'front'] : ['front', 'back'], one), one ? 'Copier calibration sheet (2-sided).pdf' : 'Copier calibration sheet (two passes).pdf', 'application/pdf'); }
  if (id === 'calReset') { if (S.printMode === 'duplex') S.calib2 = JSON.parse(JSON.stringify(DEF_CALIB2)); else S.calib = JSON.parse(JSON.stringify(DEF_CALIB)); ui.calibNotes = ''; save(); renderPrint(); toast('Back to the measured test numbers'); }
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'inkSel') { S.ink = t.value; save(); renderPrint(); }
  if (t.id === 'noteLoad' || t.id === 'noteFlip') { S.notes[t.id === 'noteFlip' ? 'flip' : S.printMode === 'duplex' ? 'load2' : 'load'] = t.value.trim(); save(); renderPrint(); }
  if (t.name === 'pmode') { S.printMode = t.value; ui.calibNotes = ''; save(); renderPrint(); }
  if (t.id === 'holesSet') { S.holes = t.checked; save(); renderPrint(); toast(t.checked ? 'Fronts will print rotated. Load the stack turned around for Pass 1.' : 'Fronts will print the normal way'); }
  if (t.id === 'swapSides') { S.backFirst = !t.checked; save(); renderPrint(); toast(t.checked ? 'Fronts will be printed first' : 'Backs will be printed first'); }
  if (t.id === 'calFile') {
    const f = t.files[0]; t.value = ''; if (!f) return;
    try {
      const pdf = await pdfjsLib.getDocument({ data: await f.arrayBuffer() }).promise, r = await PrintBack.measureCalibration(pdf);
      if (!r.calib.front && !r.calib.back) { toast('Could not find the calibration dots in that scan.'); return; }
      const d = new Date();
      const cur = activeCalib(), next = { front: r.calib.front || cur.front, back: r.calib.back || cur.back, source: `your calibration scan from ${d.toLocaleDateString()}` };
      if (S.printMode === 'duplex') S.calib2 = next; else S.calib = next;
      ui.calibNotes = r.notes.join(' ') + (!r.calib.front || !r.calib.back ? ' Only one side was found; the other side kept its old numbers.' : '');
      save(); renderPrint(); toast('Calibration saved');
    } catch (err) { console.error(err); toast('Could not read that PDF.'); }
  }
});

function renderSortControls() { $$('.nameSortSel').forEach(x => { if (x !== document.activeElement) x.value = S.nameSort; }); }
document.addEventListener('change', e => { if (e.target.classList?.contains('nameSortSel')) { S.nameSort = e.target.value; save(); render(); toast('Names ' + SORT_LABEL[S.nameSort]); } });

function render() {
  renderSortControls();
  if (ui.pid && !period()) ui.pid = S.periods[0]?.id || null;
  if (!ui.pid && S.periods.length) ui.pid = S.periods[0].id;
  if (ui.qi >= Q().length) ui.qi = 0;
  renderHeader();
  if (ui.tab === 'setup') renderSetup();
  if (ui.tab === 'scans') renderScans();
  if (ui.tab === 'grade') renderGrade();
  if (ui.tab === 'report') renderReport();
  if (ui.tab === 'print') renderPrint();
  renderOCRStatus();
}
setTab(S.key ? 'scans' : 'setup');
Reader.init(S.readerModel);
// keep the pinned header's height available to the layout (sticky panels, scrolling the selected answer into view)
try { new ResizeObserver(() => document.documentElement.style.setProperty('--hdr', $('header').offsetHeight + 'px')).observe($('header')); } catch { }
})();
