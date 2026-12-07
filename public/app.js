// Jurinex Drafting Test Lab — browser app. Talks only to the local server (server.js).
{
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};

const PROVIDERS = [
  { id: 'claude', name: 'Claude', maker: 'Anthropic', color: 'var(--claude)' },
  { id: 'gpt', name: 'GPT', maker: 'OpenAI', color: 'var(--gpt)' },
  { id: 'gemini', name: 'Gemini', maker: 'Google', color: 'var(--gemini)' },
];
const SOURCES = [{ id: 'jurinex', name: 'Jurinex', paste: true }, ...PROVIDERS];
const NAME = id => SOURCES.find(s => s.id === id)?.name || id;

// Chunking: documents above SINGLE_PASS characters are read in overlapping chunks, facts extracted per chunk, then merged.
const CHUNK = 24000, OVERLAP = 800, SINGLE_PASS = 100000, PARALLEL = 3;

let server = { models: {}, catalog: {}, envKeys: {}, rubric: [], retired: {} };
let cfg = store.get('jx.cfg', {});
cfg = { keys: {}, models: {}, catalog: {}, judges: ['claude', 'gpt', 'gemini'], include: { claude: true, gpt: true, gemini: true }, rubric: null, system: '', generator: 'claude', attachDoc: false, lang: 'en', langMode: 'only', ...cfg };
// Case files: [{id, name, size, type, pages, text, label}], kept in IndexedDB (localStorage is too small for a chargesheet bundle).
let docs = [];
const MAX_FILES = 40, MAX_TOTAL = 250 * 1024 * 1024;
const idb = (() => {
  let db; const open = () => db || (db = new Promise((ok, no) => { const r = indexedDB.open('jurinex-lab', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }));
  const tx = async (mode, fn) => { const d = await open(); return new Promise((ok, no) => { const t = d.transaction('kv', mode); const r = fn(t.objectStore('kv')); t.oncomplete = () => ok(r?.result); t.onerror = () => no(t.error); }); };
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)) };
})();
const saveDocs = () => idb.set('docs', docs).catch(() => toast('Could not save the files in the browser; re-upload them after a refresh.'));
// The combined case bundle: one file stays as it is; several files get clear separators.
// A file is used unless its text is unreadable (legacy font or scrambled PDF) and the user has not chosen to use it anyway.
const usable = d => !!d.text && !(d.textStatus === 'needs-ocr' && !d.useAnyway);
const usableDocs = () => docs.filter(usable);
const hasDocs = () => docs.some(usable);
const fileHead = (d, i) => `${d.name}${d.label ? ' · ' + d.label : ''}`;
function bundleText() {
  const ds = usableDocs(); if (!ds.length) return '';
  if (ds.length === 1) return ds[0].text;
  return ds.map((d, i) => `===== FILE ${i + 1} of ${ds.length}: ${fileHead(d)} =====\n${d.text}\n===== END OF FILE ${i + 1}: ${d.name} =====`).join('\n\n');
}
const docTitle = () => (docs.length === 1 ? docs[0].name : docs.length ? `${docs.length} case files` : '');
let meta = {};
let lastResult = null;

const api = async (path, body) => {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  let d; try { d = await r.json(); } catch { throw new Error(`Server error ${r.status}`); }
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
};
const rubric = () => (cfg.rubric?.length ? cfg.rubric : server.rubric);

// ---------- pricing (USD per 1M tokens -> rupees) ----------
let costs = store.get('jx.costs', { instruction: null, drafts: {}, judging: null });
const saveCosts = () => store.set('jx.costs', costs);
const priceOf = m => (cfg.prices && cfg.prices[m]) || server.prices?.[m] || null;
const usdInr = () => Number(cfg.usdInr) || server.usdInr || 92.9;
// Cost split: input, visible output and thinking (thinking is billed at the output rate).
function costBreak(model, usage) {
  if (!usage) return null;
  const p = priceOf(model), inTok = usage.input || 0, outAll = usage.output || 0;
  const thinkKnown = usage.thinking != null, think = thinkKnown ? usage.thinking : 0, vis = Math.max(0, outAll - think);
  const b = { inTok, outTok: vis, thinkTok: thinkKnown ? think : null, thinkUnknown: !thinkKnown, inInr: null, outInr: null, thinkInr: null, total: null, model };
  if (!p) return b;
  const t = p.over && inTok / (usage.calls || 1) > p.over.tokens ? p.over : p, r = usdInr(), f = (tok, pr) => (tok * pr) / 1e6 * r;
  const searches = usage.searches || 0, searchInr = searches ? searches * (usage.searchPrice || 0) / 1000 * r : null;
  return { ...b, searches, searchInr, inInr: f(inTok, t.in), outInr: f(vis, t.out), thinkInr: thinkKnown ? f(think, t.out) : null, total: f(inTok, t.in) + f(outAll, t.out) + (searchInr || 0) };
}
const costInr = (model, usage) => costBreak(model, usage)?.total ?? null;
function addBreak(a, b) {
  if (!a) return b; if (!b) return a;
  const n = (x, y) => (x == null && y == null ? null : (x || 0) + (y || 0));
  return { inTok: a.inTok + b.inTok, outTok: a.outTok + b.outTok, thinkTok: n(a.thinkTok, b.thinkTok), thinkUnknown: a.thinkUnknown || b.thinkUnknown, inInr: n(a.inInr, b.inInr), outInr: n(a.outInr, b.outInr), thinkInr: n(a.thinkInr, b.thinkInr), searches: (a.searches || 0) + (b.searches || 0), searchInr: n(a.searchInr, b.searchInr), total: n(a.total, b.total) };
}
const tok = n => (n == null ? '–' : fmt(Math.round(n)));
function breakText(b) {
  if (!b) return '';
  if (b.total == null) return `Input ${tok(b.inTok)} tokens · Output ${tok(b.outTok + (b.thinkTok || 0))} tokens · no price set for ${b.model || 'this model'}`;
  const think = b.thinkUnknown && !b.thinkTok ? '' : ` · Thinking ${tok(b.thinkTok)} tok ${inr(b.thinkInr)}`;
  return `Input ${tok(b.inTok)} tok ${inr(b.inInr)} · Output${b.thinkUnknown && !b.thinkTok ? ' (incl. thinking)' : ''} ${tok(b.outTok)} tok ${inr(b.outInr)}${think} · Total ${inr(b.total)}`;
}
const inr = v => (v == null || Number.isNaN(v) ? '–' : '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const sumCost = a => a.reduce((t, x) => (x == null ? t : (t ?? 0) + x), null);
function runTotal() { return sumCost([costs.suggest?.inr, costs.instruction?.inr, ...Object.values(costs.drafts || {}).map(d => d?.inr), costs.judging?.inr]); }
const catalog = p => {
  const list = (cfg.catalog[p]?.length ? cfg.catalog[p] : server.catalog[p] || []).slice();
  const cur = model(p); if (cur && !list.includes(cur)) list.unshift(cur);
  return list;
};
const model = p => cfg.models[p] || server.models[p] || '';
const saveCfg = () => store.set('jx.cfg', cfg);
const words = t => (t.trim().match(/\S+/g) || []).length;
// Indic scripts take far more tokens than English: about 1 token per 4 English characters, but roughly 1 per 2 characters of Indic or Arabic script.
const estTokens = t => { let a = 0, n = 0; for (const ch of String(t || '')) (ch.charCodeAt(0) < 128 ? a++ : n++); return Math.ceil(a / 4 + n * 0.5); };
const tokens = estTokens;
const fmt = n => n.toLocaleString('en-IN');
// ---------- output languages (English + the 22 languages of the Eighth Schedule) ----------
// tpw = rough output tokens per word for cost estimates; tier = how well current models write formal legal text in it.
const LANGS = [
  { id: 'en', name: 'English', native: 'English', script: 'Latin', code: 'en-IN', tpw: 1.4, tier: 'strong' },
  { id: 'hi', name: 'Hindi', native: 'हिन्दी', script: 'Devanagari', code: 'hi-IN', tpw: 2.6, tier: 'strong' },
  { id: 'bn', name: 'Bengali', native: 'বাংলা', script: 'Bengali', code: 'bn-IN', tpw: 2.8, tier: 'strong' },
  { id: 'mr', name: 'Marathi', native: 'मराठी', script: 'Devanagari', code: 'mr-IN', tpw: 3.0, tier: 'strong' },
  { id: 'te', name: 'Telugu', native: 'తెలుగు', script: 'Telugu', code: 'te-IN', tpw: 3.8, tier: 'strong' },
  { id: 'ta', name: 'Tamil', native: 'தமிழ்', script: 'Tamil', code: 'ta-IN', tpw: 3.8, tier: 'strong' },
  { id: 'gu', name: 'Gujarati', native: 'ગુજરાતી', script: 'Gujarati', code: 'gu-IN', tpw: 2.8, tier: 'strong' },
  { id: 'ur', name: 'Urdu', native: 'اردو', script: 'Perso-Arabic (Nastaliq)', code: 'ur-IN', tpw: 2.0, tier: 'strong', rtl: true },
  { id: 'kn', name: 'Kannada', native: 'ಕನ್ನಡ', script: 'Kannada', code: 'kn-IN', tpw: 3.8, tier: 'strong' },
  { id: 'ml', name: 'Malayalam', native: 'മലയാളം', script: 'Malayalam', code: 'ml-IN', tpw: 4.2, tier: 'strong' },
  { id: 'or', name: 'Odia', native: 'ଓଡ଼ିଆ', script: 'Odia', code: 'or-IN', tpw: 3.4, tier: 'fair' },
  { id: 'pa', name: 'Punjabi', native: 'ਪੰਜਾਬੀ', script: 'Gurmukhi', code: 'pa-IN', tpw: 2.6, tier: 'strong' },
  { id: 'as', name: 'Assamese', native: 'অসমীয়া', script: 'Assamese (Bengali-Assamese)', code: 'as-IN', tpw: 3.2, tier: 'fair' },
  { id: 'mai', name: 'Maithili', native: 'मैथिली', script: 'Devanagari', code: 'mai-IN', tpw: 3.0, tier: 'fair' },
  { id: 'sa', name: 'Sanskrit', native: 'संस्कृतम्', script: 'Devanagari', code: 'sa-IN', tpw: 3.6, tier: 'fair' },
  { id: 'ne', name: 'Nepali', native: 'नेपाली', script: 'Devanagari', code: 'ne-IN', tpw: 2.8, tier: 'fair' },
  { id: 'kok', name: 'Konkani', native: 'कोंकणी', script: 'Devanagari', code: 'kok-IN', tpw: 3.2, tier: 'fair' },
  { id: 'sd', name: 'Sindhi', native: 'سنڌي', script: 'Perso-Arabic (Naskh)', code: 'sd-IN', tpw: 2.4, tier: 'limited', rtl: true },
  { id: 'sd-deva', name: 'Sindhi (Devanagari)', native: 'सिन्धी', script: 'Devanagari', code: 'sd-Deva-IN', tpw: 3.0, tier: 'limited' },
  { id: 'ks', name: 'Kashmiri', native: 'کٲشُر', script: 'Perso-Arabic (Nastaliq)', code: 'ks-IN', tpw: 2.6, tier: 'limited', rtl: true },
  { id: 'doi', name: 'Dogri', native: 'डोगरी', script: 'Devanagari', code: 'doi-IN', tpw: 3.2, tier: 'limited' },
  { id: 'mni', name: 'Manipuri (Meetei Mayek)', native: 'ꯃꯩꯇꯩꯂꯣꯟ', script: 'Meetei Mayek', code: 'mni-Mtei-IN', tpw: 5, tier: 'limited' },
  { id: 'mni-beng', name: 'Manipuri (Bengali script)', native: 'মৈতৈলোন্', script: 'Bengali', code: 'mni-IN', tpw: 3.4, tier: 'limited' },
  { id: 'brx', name: 'Bodo', native: 'बड़ो', script: 'Devanagari', code: 'brx-IN', tpw: 3.4, tier: 'limited' },
  { id: 'sat', name: 'Santali', native: 'ᱥᱟᱱᱛᱟᱲᱤ', script: 'Ol Chiki', code: 'sat-IN', tpw: 5, tier: 'limited' },
];
const TIER_NOTE = {
  strong: '',
  fair: 'Current models write this language less reliably than English or Hindi. Expect some literal or inconsistent legal terms; have a lawyer who reads it check the draft.',
  limited: 'Low-resource language for current models. Legal vocabulary, statute names and even script can slip (some models fall back to Hindi, English or the wrong script). Treat scores as indicative and have a native-speaking advocate verify.',
};
const lang = () => LANGS.find(l => l.id === cfg.lang) || LANGS[0];
const bilingual = () => lang().id !== 'en' && cfg.langMode === 'bi';
// Output tokens per word of the expected draft (bilingual = English plus the other language, both in full).
const outTpw = () => (bilingual() ? 1.4 + lang().tpw : lang().tpw);
function languageNote() {
  const L = lang(); if (L.id === 'en') return '';
  const nm = `${L.name} (${L.native}), in ${L.script} script`;
  const common = [
    `- Use the formal legal register used in Indian courts and government legal documents in ${L.name}, not conversational or word-for-word machine translation.`,
    `- Statutes: write the name of each Act as it appears in its official ${L.name} version where one exists, followed the first time by the English short title and year in brackets, for example: [${L.name} name of the Act], 1872 (Indian Contract Act, 1872). Keep section, article, rule and order numbers exactly. If you are not sure of an official ${L.name} name, use the English name. Never invent a translated name.`,
    `- Legal terms: use the settled ${L.name} legal term. Where a reader could be unsure, add the English term in brackets the first time it appears.`,
    `- Keep party names, addresses, amounts, dates, case numbers and section numbers exactly as given. Write all numbers with the digits 0-9, and money as ₹ figures followed by the amount in words in ${L.name}.`,
  ];
  if (bilingual()) return [`OUTPUT LANGUAGE: Bilingual, English and ${nm}.`,
    `- For each heading, numbered paragraph and clause, write the English text first and the ${L.name} version directly below it, with the same number. Do not put the two languages in separate halves of the document.`,
    `- Include a clause stating that if the English and ${L.name} versions differ, the English version prevails, unless the instruction says otherwise.`, ...common].join('\n');
  return [`OUTPUT LANGUAGE: Write the entire draft in ${nm}.`,
    `- Every heading, clause, schedule, cause title, prayer, verification and signature line must be in ${L.name}. Do not leave English sentences, except proper nouns and the bracketed English terms allowed below.`, ...common].join('\n');
}
function renderLang() {
  const L = lang();
  $('#outLang').innerHTML = LANGS.map(l => `<option value="${l.id}" ${l.id === L.id ? 'selected' : ''}>${esc(l.name)}${l.id === 'en' ? '' : ' · ' + esc(l.native)}</option>`).join('');
  $('#langMode').value = cfg.langMode === 'bi' ? 'bi' : 'only'; $('#langMode').disabled = L.id === 'en';
  const note = TIER_NOTE[L.tier];
  $('#langInfo').innerHTML = L.id === 'en' ? '' : `<div class="lang-info ${L.tier}"><div><b>${esc(L.name)}</b> · ${esc(L.script)} script${L.rtl ? ' · right-to-left' : ''} · about ${outTpw().toFixed(1)} tokens per word (English 1.4), so drafts cost more${note ? `<div class="sum" style="margin-top:4px">${esc(note)}</div>` : ''}</div>
    <details><summary>Language rule added to the instruction for every model, Jurinex and the judges</summary><pre dir="ltr">${esc(languageNote())}</pre></details></div>`;
  SOURCES.forEach(s => { const t = $('#t-' + s.id); if (t) t.dir = L.rtl && !bilingual() ? 'rtl' : 'auto'; });
}
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 2200); }
async function copy(t, msg = 'Copied') { try { await navigator.clipboard.writeText(t); toast(msg); } catch { toast('Copy blocked by the browser. Select the text and press Ctrl+C.'); } }

// ---------- Step 1: document ----------
function chunkText(text) {
  if (text.length <= CHUNK) return [text];
  const out = []; let i = 0;
  while (i < text.length) {
    let end = Math.min(i + CHUNK, text.length);
    if (end < text.length) { const br = text.lastIndexOf('\n', end); if (br > i + CHUNK * 0.6) end = br; }
    out.push(text.slice(i, end));
    if (end >= text.length) break;
    i = end - OVERLAP;
  }
  return out;
}

async function readFile(file) {
  const ext = file.name.toLowerCase().split('.').pop();
  if (file.size > 50 * 1024 * 1024) throw new Error('File is over 50 MB.');
  if (ext === 'doc') throw new Error('Old .doc files are not supported. Open it in Word and save as .docx.');
  if (ext === 'pdf') {
    if (!window.pdfjsLib) throw new Error('PDF reader did not load. Check the vendor folder.');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      docStatus(`Reading page ${n} of ${pdf.numPages}…`);
      const tc = await (await pdf.getPage(n)).getTextContent();
      pages.push(tc.items.map(it => it.str + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+\n/g, '\n').trim());
    }
    return { type: 'PDF', pages: pdf.numPages, text: pages.join('\n\n') };
  }
  if (ext === 'docx') {
    if (!window.mammoth) throw new Error('Word reader did not load. Check the vendor folder.');
    const r = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return { type: 'DOCX', pages: null, text: r.value.replace(/\n{3,}/g, '\n\n').trim() };
  }
  if (['txt', 'md', 'text'].includes(ext) || file.type.startsWith('text/')) return { type: ext.toUpperCase(), pages: null, text: (await file.text()).trim() };
  throw new Error('Unsupported file type. Use PDF, DOCX, TXT or MD.');
}

const FILE_TYPES = ['Client brief / notes', 'FIR', 'Complaint', 'Chargesheet / final report', 'Statement of witness', 'Court order', 'Judgment', 'Bail order', 'Plaint / petition', 'Written statement / reply', 'Affidavit', 'Agreement / contract', 'Legal notice', 'Reply to notice', 'Correspondence / email', 'Exhibit / evidence', 'Medical / forensic report', 'Other'];
const GUESS = [[/\bfir\b|first.?information/i, 'FIR'], [/charge.?sheet|final.?report|\b173\b|\b193\b/i, 'Chargesheet / final report'], [/bail/i, 'Bail order'], [/judg(e)?ment|verdict/i, 'Judgment'], [/order/i, 'Court order'],
  [/witness|statement|161|180\b/i, 'Statement of witness'], [/complaint/i, 'Complaint'], [/plaint|petition|writ|suit/i, 'Plaint / petition'], [/written.?statement|reply|response/i, 'Written statement / reply'], [/affidavit/i, 'Affidavit'],
  [/agreement|contract|deed|nda|mou|lease|term.?sheet/i, 'Agreement / contract'], [/notice/i, 'Legal notice'], [/mail|letter|correspond/i, 'Correspondence / email'], [/exhibit|annex|evidence/i, 'Exhibit / evidence'], [/medical|mlc|post.?mortem|forensic|fsl/i, 'Medical / forensic report'], [/brief|note|facts|instruction/i, 'Client brief / notes']];
const guessType = n => (GUESS.find(([re]) => re.test(n.replace(/[_\-.]+/g, ' '))) || [, ''])[1];
const kb = n => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

async function onFiles(list) {
  const files = [...(list || [])]; if (!files.length) return;
  const errs = []; let added = 0;
  for (const [n, file] of files.entries()) {
    if (docs.length >= MAX_FILES) { errs.push(`Only ${MAX_FILES} files per case; skipped the rest.`); break; }
    if (docs.some(d => d.name === file.name && d.size === file.size)) { errs.push(`${file.name} is already in the list.`); continue; }
    if (docs.reduce((a, d) => a + (d.size || 0), 0) + file.size > MAX_TOTAL) { errs.push(`${file.name} skipped: the case would pass ${kb(MAX_TOTAL)}.`); continue; }
    docStatus(`Reading ${file.name}${files.length > 1 ? ` (${n + 1} of ${files.length})` : ''}…`);
    try {
      const r = await readFile(file);
      docs.push(faithful({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: file.name, size: file.size, label: guessType(file.name), ...r })); added++;
      renderDoc();
    } catch (e) { errs.push(`${file.name}: ${e.message}`); }
  }
  $('#fileIn').value = '';
  if (added) { costs.instruction = null; saveCosts(); renderCostBar(); await saveDocs(); }
  renderDoc(); renderEstimate();
  docStatus(errs.join(' '), errs.length > 0);
}
function docStatus(t, err) { const s = $('#docStatus'); s.textContent = t; s.className = 'status' + (err ? ' err' : ''); }

// Indian-language files: convert Kruti Dev, repair scrambled PDF text, detect language and script.
function faithful(d) {
  if (!d.text || !window.Indic) return d;
  const n = Indic.normalise(d.text);
  return { ...d, text: n.text, textStatus: n.status, textNotes: n.notes, langInfo: { indic: n.info.indic, scripts: n.info.scripts.map(x => ({ script: x.script, language: x.language, sure: x.sure, share: x.share })) } };
}
const langLine = d => (d.langInfo?.scripts || []).map(x => `${x.language}${x.sure ? '' : '?'}${x.script !== 'Latin' && !x.language.includes(x.script) ? ` (${x.script})` : ''} ${Math.round(x.share * 100)}%`).join(' · ');
const indicDocs = () => usableDocs().filter(d => d.langInfo?.indic);
const sourceLangs = () => {
  const all = indicDocs().flatMap(d => d.langInfo.scripts.filter(x => x.script !== 'Latin'));
  const sure = all.filter(x => x.sure), seen = new Set(sure.map(x => x.script));
  return [...new Set([...sure.map(x => x.language), ...all.filter(x => !x.sure && !seen.has(x.script)).map(x => `${x.language} (${x.script} script)`)])];
};
// The rule for case files in Indian languages: read and quote the original, never paraphrase names, sections, dates or amounts.
function sourceNote() {
  const L = sourceLangs(); if (!L.length) return '';
  const files = indicDocs().map(d => d.name).join(', ');
  const verbatim = (cfg.srcMode || 'verbatim') === 'verbatim';
  return [`SOURCE LANGUAGE: Some case files are in ${L.join(', ')} (${files}).`,
    '- Read the original-language text itself; do not rely on a summary or on your own translation of it.',
    verbatim ? '- When the draft relies on a statement, allegation, order or document from these files, quote the relevant words exactly in the original script, followed by your English translation in square brackets.'
      : '- You may translate facts from these files into the language of the draft, but keep the meaning exact.',
    '- Never translate, transliterate or paraphrase names of people and places, FIR, case and exhibit numbers, section numbers, dates or amounts: copy them exactly as they appear in the file (a transliteration may follow in brackets).',
    '- If a passage is unclear, garbled or ambiguous, say so and leave a placeholder instead of guessing.'].join('\n');
}
const scriptTokens = () => { const out = {}; for (const d of usableDocs()) for (const [k, v] of Object.entries(Indic.byScript(d.text))) { if (k === 'Other') continue; out[k] = (out[k] || 0) + v.tokens; } return Object.entries(out).sort((a, b) => b[1] - a[1]); };

// Smallest context window among the models that will read the files, and the share the files would use.
const ctxOf = m => server.context?.[m] || server.defaultContext || 200000;
function contextCheck(tok) {
  // Writing the instruction reads large bundles in parts, so only the drafting models (when the full text is sent) can hit the limit.
  const readers = [];
  if (cfg.attachDoc) PROVIDERS.filter(p => cfg.include[p.id] !== false).forEach(p => readers.push({ who: NAME(p.id), m: model(p.id) }));
  return readers.map(r => ({ ...r, ctx: ctxOf(r.m), share: tok / ctxOf(r.m) })).sort((a, b) => b.share - a.share);
}
function renderDoc() {
  const has = docs.length > 0;
  $('#fileArea').hidden = !has; $('#dropArea').classList.toggle('compact', has);
  $('#genPrompt').disabled = !hasDocs();
  $('#r1').textContent = has ? docTitle() : 'Optional upload';
  if (!has) { $('#fileArea').innerHTML = ''; steps(); renderSrc(); if ($('#role')?.options.length) { if (dtypeMode === 'pick' && sel && !sugList().some(x => x.title === sel.title)) { sel = null; store.set('jx.sel', null); dtypeMode = 'auto'; } renderRole(); } return; }
  const all = bundleText(), tok = estTokens(all), totalSize = docs.reduce((a, d) => a + (d.size || 0), 0);
  const nChunks = all.length > SINGLE_PASS ? usableDocs().reduce((a, d) => a + chunkText(d.text).length, 0) : 1;
  const gm = model(cfg.generator);
  const est = costBreak(gm, nChunks > 1 ? { input: Math.round(tok * 1.04) + 2500 * nChunks, output: 1500 * nChunks + 3000, calls: nChunks + 1 } : { input: tok + 1500, output: 3000, calls: 1 });
  const worst = contextCheck(tok)[0] || { share: 0 };
  const row = (d, i) => {
    const scanned = d.type === 'PDF' && d.pages && d.text.length < d.pages * 80;
    return `<li class="file" data-id="${d.id}">
      <div class="ic">${esc(d.type)}</div>
      <div class="fmain"><div class="fname"><span class="fno">${i + 1}</span><b title="${esc(d.name)}">${esc(d.name)}</b></div>
        <div class="stats">${d.pages ? `<span><strong>${d.pages}</strong> pages</span>` : ''}<span><strong>${fmt(words(d.text))}</strong> words</span><span>about <strong>${fmt(estTokens(d.text))}</strong> tokens</span><span>${kb(d.size || d.text.length)}</span></div>
        ${d.langInfo?.scripts?.length && d.textStatus !== 'needs-ocr' ? `<div class="langline" title="Detected from the text">${esc(langLine(d))}</div>` : ''}
        ${d.textStatus === 'converted' || d.textStatus === 'repaired' ? `<div class="fnote">${esc(d.textNotes.join(' '))}</div>` : ''}
        ${d.textStatus === 'needs-ocr' ? `<div class="warn sm">${esc(d.textNotes.join(' '))} ${d.useAnyway ? 'You chose to use it anyway.' : 'It is left out of the instruction and drafts.'} <button class="sm ghost" data-anyway="${d.id}">${d.useAnyway ? 'Leave it out' : 'Use anyway'}</button></div>` : ''}
        ${scanned ? `<div class="warn sm">Very little text found: this looks like a scanned PDF. Scanned pages need OCR, which this lab does not do yet${d.langInfo?.indic || /[^\x00-\x7F]/.test(d.name) ? ' (for Hindi, Marathi and other Indian scripts, Google Document AI reads them well)' : ''}. For now run OCR elsewhere, for example Adobe Acrobat "Recognize text" with the right language, and upload the result.</div>` : ''}${!d.text ? '<div class="warn sm">No text could be read from this file.</div>' : ''}</div>
      <select class="ftype" data-label="${d.id}" aria-label="Document type of ${esc(d.name)}"><option value="">Document type…</option>${FILE_TYPES.map(t => `<option ${t === d.label ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
      <div class="row fbtn"><button class="sm ghost icon" data-up="${d.id}" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(d.name)} up" title="Move up">↑</button><button class="sm ghost icon" data-down="${d.id}" ${i === docs.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(d.name)} down" title="Move down">↓</button><button class="sm" data-viewdoc="${d.id}">View</button><button class="sm" data-rm="${d.id}" aria-label="Remove ${esc(d.name)}">Remove</button></div></li>`;
  };
  $('#fileArea').innerHTML = `
    <div class="case-sum"><div class="stats"><span><strong>${docs.length}</strong> file${docs.length > 1 ? 's' : ''}</span><span><strong>${kb(totalSize)}</strong></span><span><strong>${fmt(words(all))}</strong> words</span><span>about <strong>${fmt(tok)}</strong> tokens</span><span>${nChunks > 1 ? `<strong>${nChunks}</strong> chunks · read in parts` : 'read in one pass'}</span></div>
      <div class="row" style="gap:6px"><button class="sm" id="viewAll">View all text</button><button class="sm ghost" id="rmAll">Remove all</button></div></div>
    ${(() => { const st = scriptTokens(); if (st.length < 2 && !(st[0] && st[0][0] !== 'Latin')) return ''; const m = model(cfg.generator);
      return `<div class="costline">By script (input to ${esc(m)} per reading): ${st.map(([k, n]) => `${esc(k)} ${fmt(n)} tok · ${inr(costBreak(m, { input: n, output: 0, calls: 1 })?.inInr)}`).join(' &nbsp;|&nbsp; ')}. Indian scripts take about 2 to 3 times more tokens than the same text in English.</div>`; })()}
    <div class="costline">Reading ${docs.length > 1 ? 'all files' : 'the file'} to write the instruction with ${esc(NAME(cfg.generator))} (${esc(gm)}): about <b>${est?.total != null ? inr(est.total) : '–'}</b>${est?.total != null ? ` (input ${inr(est.inInr)}, output ${inr(est.outInr)})` : ''}${cfg.attachDoc ? `. Sending the full text with the instruction adds about ${fmt(tok)} input tokens to every draft (see Step 3 estimate).` : '.'}</div>
    ${worst.share >= 1 ? `<div class="warn">Too large: the files are about ${fmt(tok)} tokens, more than ${esc(worst.who)} can read at once (${fmt(worst.ctx)} tokens for ${esc(worst.m)}). That model would reject the request. Untick "Also send the full text of all case files" in Step 2 (the instruction already carries the facts), remove files, or choose a model with a larger context.</div>`
      : worst.share >= 0.6 ? `<div class="warn">Close to the limit: the files use about ${Math.round(worst.share * 100)}% of the ${fmt(worst.ctx)}-token context of ${esc(worst.m)} (${esc(worst.who)}, which gets the full text with the instruction). Long inputs cost more and models miss details more often; consider removing files that are not needed.</div>` : ''}
    <ol class="files">${docs.map(row).join('')}</ol>`;
  const at = id => docs.findIndex(d => d.id === id);
  const move = (id, by) => { const i = at(id), j = i + by; if (j < 0 || j >= docs.length) return; [docs[i], docs[j]] = [docs[j], docs[i]]; saveDocs(); renderDoc(); $(`[data-${by < 0 ? 'up' : 'down'}="${id}"]:not([disabled])`)?.focus(); };
  $$('[data-up]').forEach(b => b.onclick = () => move(b.dataset.up, -1));
  $$('[data-down]').forEach(b => b.onclick = () => move(b.dataset.down, 1));
  $$('[data-anyway]').forEach(b => b.onclick = () => { const d = docs[at(b.dataset.anyway)]; d.useAnyway = !d.useAnyway; saveDocs(); renderDoc(); renderEstimate(); });
  $$('[data-label]').forEach(el => el.onchange = () => { docs[at(el.dataset.label)].label = el.value; saveDocs(); });
  $$('[data-viewdoc]').forEach(b => b.onclick = () => { const d = docs[at(b.dataset.viewdoc)]; openReader(fileHead(d), d.text); });
  $$('[data-rm]').forEach(b => b.onclick = () => { docs.splice(at(b.dataset.rm), 1); costs.instruction = null; saveCosts(); renderCostBar(); saveDocs(); renderDoc(); renderEstimate(); });
  $('#viewAll').onclick = () => openReader(docTitle(), all);
  $('#rmAll').onclick = () => { docs = []; costs.instruction = null; saveCosts(); renderCostBar(); saveDocs(); renderDoc(); renderEstimate(); };
  // drag to reorder (buttons do the same for keyboard users)
  $$('#fileArea li.file').forEach(li => {
    li.draggable = true;
    li.ondragstart = e => { e.dataTransfer.setData('text/x-jx-file', li.dataset.id); li.classList.add('dragging'); };
    li.ondragend = () => li.classList.remove('dragging');
    li.ondragover = e => { if (e.dataTransfer.types.includes('text/x-jx-file')) { e.preventDefault(); li.classList.add('dropto'); } };
    li.ondragleave = () => li.classList.remove('dropto');
    li.ondrop = e => { const id = e.dataTransfer.getData('text/x-jx-file'); if (!id) return; e.preventDefault(); e.stopPropagation(); const from = at(id), to = at(li.dataset.id); const [m] = docs.splice(from, 1); docs.splice(to, 0, m); saveDocs(); renderDoc(); };
  });
  steps(); renderSrc(); if (typeof renderRole === 'function' && $('#role')?.options.length) { renderRole(); autoSuggest(); }
}


// ---------- role and suggested drafts ----------
const ROLES = [
  { id: '', name: 'No side', sub: 'Neutral drafting' },
  { id: 'petitioner', name: 'Petitioner', sub: 'Plaintiff · Applicant · Complainant · Appellant', desc: 'the party that approaches the court or authority seeking relief (petitioner, plaintiff, applicant, complainant or appellant)' },
  { id: 'respondent', name: 'Respondent', sub: 'Defendant · Accused', desc: 'the party answering the case (respondent, defendant, accused or opposite party)' },
  { id: 'intervenor', name: 'Intervenor', sub: 'Third-party applicant', desc: 'a third party seeking to join the proceedings (intervenor or third-party applicant), who must show locus standi and how its own rights are affected' },
];
// Category filter chips are hidden for now (users found them confusing). Set to true to bring them back.
const SHOW_CATEGORY_CHIPS = false;
const CATS = ['Summarisation', 'Drafting', 'Citation', 'Prelitigation', 'Court Ready Documents', 'Grounds', 'Detailed Summary', 'Concise Summary'];
const CAT_HINT = {
  'Summarisation': 'Summarise the case for the advocate: parties, facts, issues, stage and what this side needs next.',
  'Citation': 'Cite only judgments and provisions you are sure exist, with full citation (parties, year, reporter or neutral citation). Mark anything you cannot verify as [verify].',
  'Prelitigation': 'This is a pre-litigation document: set out the facts, the legal basis and a clear demand or response with a time limit.',
  'Court Ready Documents': 'Make it ready to file: proper cause title, court and case number placeholders, numbered paragraphs, prayer, verification and advocate block as applicable.',
  'Grounds': 'Set out numbered grounds, each with the facts it rests on and the provision or principle supporting it, strongest first.',
  'Detailed Summary': 'Give a detailed summary: chronology with dates, parties, allegations, evidence, issues, defences, gaps in the record and next steps.',
  'Concise Summary': 'Keep it to about one page: who, what, when, the key issue and the relief or outcome sought.',
  'Drafting': '',
};
const CAT_ICON = { 'Summarisation': '≡', 'Drafting': '✎', 'Citation': '§', 'Prelitigation': '✉', 'Court Ready Documents': '⚖', 'Grounds': '☰', 'Detailed Summary': '▤', 'Concise Summary': '▭' };
const S = (title, document_type, category, why, provision = '') => ({ title, document_type, category, why, provision });
const COMMON = [
  S('Concise one-page case summary', 'Concise case summary', 'Concise Summary', 'A quick brief for the advocate before the hearing.'),
  S('Detailed summary with chronology and issues', 'Detailed case summary', 'Detailed Summary', 'Puts every date, allegation and gap in one place.'),
  S('Case summary for the client', 'Case summary', 'Summarisation', 'Plain-language status for the client.'),
  S('Research note with Supreme Court and High Court authorities', 'Research note on authorities', 'Citation', 'Finds binding precedent for this side; every citation must be verified.'),
  S('Table of unverified facts and placeholders to confirm before filing', 'Table of unverified placeholders', 'Drafting', 'Lists every blank, assumption and fact still to be confirmed.'),
];
const STARTER = {
  '': [
    S('Draft the main document from the case files', 'Document as needed by the case', 'Drafting', 'Let the instruction step pick the right document.'),
    S('List of dates and synopsis', 'List of dates and synopsis', 'Court Ready Documents', 'Standard opening of most petitions and appeals.'),
    S('Legal notice', 'Legal notice', 'Prelitigation', 'Formal demand before going to court.'),
    ...COMMON],
  petitioner: [
    S('Petition to quash the FIR', 'Quashing petition', 'Drafting', 'For an accused who wants the FIR or proceedings quashed by the High Court.', 'Section 528 BNSS; Section 482 CrPC for older matters'),
    S('Anticipatory bail application', 'Anticipatory bail application', 'Drafting', 'Protection from arrest before it happens.', 'Section 482 BNSS; Section 438 CrPC for older matters'),
    S('Regular bail application', 'Bail application', 'Drafting', 'Release after arrest.', 'Sections 480 / 483 BNSS; Sections 437 / 439 CrPC for older matters'),
    S('Writ petition', 'Writ petition', 'Drafting', 'Against action of the State or a public authority.', 'Article 226 / 227 of the Constitution'),
    S('Plaint for a civil suit', 'Plaint', 'Drafting', 'Starts a civil suit for recovery, injunction or declaration.', 'Order VII CPC'),
    S('Application for interim relief or stay', 'Interim application', 'Drafting', 'Urgent protection while the main matter is pending.'),
    S('Affidavit of verification', 'Affidavit of verification', 'Court Ready Documents', 'Required with most petitions; separates knowledge, records and legal submissions.'),
    S('Synopsis and list of dates', 'Synopsis and list of dates', 'Court Ready Documents', 'Required at the front of petitions in most High Courts.'),
    S('Grounds of the petition', 'Grounds', 'Grounds', 'The legal heart of the petition.'),
    S('Written submissions', 'Written submissions', 'Court Ready Documents', 'Short argument note for the bench.'),
    S('Hearing note for the advocate', 'Hearing note', 'Court Ready Documents', 'Points to argue, with each legal ingredient tested against the record.'),
    S('Rejoinder to the respondent\'s reply', 'Rejoinder', 'Drafting', 'Answers new points raised in the reply.'),
    S('Legal notice before filing', 'Legal notice', 'Prelitigation', 'Often required or useful before a suit.'),
    S('Complaint to the magistrate', 'Private complaint', 'Prelitigation', 'When the police do not register or act on an FIR.', 'Sections 175(3) / 223 BNSS; Sections 156(3) / 200 CrPC for older matters'),
    ...COMMON],
  respondent: [
    S('Reply / counter-affidavit to the petition', 'Counter-affidavit', 'Drafting', 'Answers each paragraph of the petition.'),
    S('Written statement', 'Written statement', 'Drafting', 'Defence to a civil suit, para-wise.', 'Order VIII CPC'),
    S('Objections to the bail application', 'Objections to bail', 'Drafting', 'For the complainant or State opposing bail.'),
    S('Discharge application', 'Discharge application', 'Drafting', 'For an accused where the material does not disclose an offence.', 'Sections 250 / 262 BNSS; Sections 227 / 239 CrPC for older matters'),
    S('Application to vacate the interim order', 'Application to vacate stay', 'Drafting', 'Removes an ex parte interim order against this side.'),
    S('Preliminary objections and grounds of defence', 'Preliminary objections', 'Grounds', 'Maintainability, limitation, jurisdiction and merits.'),
    S('Written submissions for the respondent', 'Written submissions', 'Court Ready Documents', 'Argument note for the bench.'),
    S('Hearing note for the advocate', 'Hearing note', 'Court Ready Documents', 'Points to answer, with page references to the record.'),
    S('Reply to the legal notice', 'Reply to legal notice', 'Prelitigation', 'Denies liability and sets the record before any suit.'),
    ...COMMON],
  intervenor: [
    S('Intervention application', 'Intervention application', 'Drafting', 'Seeks leave to join, showing locus standi and how the outcome affects the applicant.', 'Order I Rule 10 CPC / inherent powers of the court'),
    S('Affidavit in support of the intervention', 'Affidavit in support', 'Court Ready Documents', 'Verifies the facts behind the application.'),
    S('Grounds showing locus standi', 'Grounds for intervention', 'Grounds', 'Why this party must be heard.'),
    S('Written submissions of the intervenor', 'Written submissions', 'Court Ready Documents', 'Short argument note for the bench.'),
    S('Hearing note for the advocate', 'Hearing note', 'Court Ready Documents', 'Points to argue at the admission of the intervention.'),
    S('Representation to the authority', 'Representation', 'Prelitigation', 'Raises the issue with the authority before or alongside court.'),
    ...COMMON],
};
const role = () => ROLES.find(r => r.id === (cfg.role || '')) || ROLES[0];
let sel = store.get('jx.sel', null);          // the suggestion the user picked
let sugAI = store.get('jx.sug', {});           // { [roleId]: {items, case_type, court, stage, summary, model, at} }
let sugCat = 'All';
function roleNote() {
  const R = role(); if (!R.id && !sel) return '';
  const out = [];
  if (R.id) out.push(`SIDE: Draft for the ${R.name}, ${R.desc}.`);
  if (sel) out.push(`DOCUMENT: ${sel.document_type || sel.title}${sel.provision ? ` (${sel.provision})` : ''}. Task: ${sel.title}.${sel.category ? ` Category: ${sel.category}.` : ''}`);
  if (R.id) out.push('- Write from that side\'s point of view: present the facts and law in its favour, press the reliefs or defences it needs, and make no admission against it.', '- Use the cause title, format, verification and prayer this document needs from this side in Indian courts.');
  if (sel?.category && CAT_HINT[sel.category]) out.push('- ' + CAT_HINT[sel.category]);
  return out.join('\n');
}
const filesSig = () => usableDocs().map(d => `${d.name}:${d.text.length}`).sort().join('|');
const aiFor = id => { const a = sugAI[id]; return a && a.sig === filesSig() ? a : null; };
// The suggestion list for the current side: from the case files when analysed, starter items fill categories the model missed.
function sugList() {
  const R = role(), ai = aiFor(R.id), aiItems = ai?.items || [];
  return aiItems.length ? [...aiItems, ...STARTER[R.id].filter(x => !aiItems.some(a => a.category === x.category)).map(x => ({ ...x, starter: true }))] : STARTER[R.id];
}
// "Document to draft" mirrors the suggestion list, so choosing in either selects the same draft.
let dtypeMode = 'auto';   // 'auto' | 'pick' | 'other'
function renderDtype() {
  const el = $('#dtype'), R = role(), ai = aiFor(R.id), list = sugList();
  const head = ai ? `Suggested for this case${ai.case_type ? ' · ' + ai.case_type : ''}` : `${R.id ? 'For the ' + R.name.toLowerCase() : 'Common drafts'}${hasDocs() ? ' (analysing the case files gives a better list)' : ''}`;
  const val = dtypeMode === 'other' ? '__other' : dtypeMode === 'pick' && sel ? 'i:' + list.findIndex(x => x.title === sel.title) : 'auto';
  el.innerHTML = `<option value="auto">${hasDocs() ? 'Auto-detect from case files' : 'Auto-detect'}</option>`
    + `<optgroup label="${esc(head)}">${list.map((x, i) => `<option value="i:${i}">${esc(x.title)}</option>`).join('')}</optgroup>`
    + (dtypeMode === 'pick' && sel && !list.some(x => x.title === sel.title) ? `<option value="i:-1">${esc(sel.title)}</option>` : '')
    + '<option value="__other">Other (type your own)…</option>';
  el.value = [...el.options].some(o => o.value === val) ? val : 'auto';
  $('#dtypeOther').hidden = dtypeMode !== 'other';
  if (sugBusy) el.options[0].textContent = 'Reading the case files…';
}
function dtypeValue() {
  if (dtypeMode === 'other') return $('#dtypeOther').value.trim() || 'auto';
  if (dtypeMode === 'pick' && sel) return sel.document_type || sel.title;
  return 'auto';
}
function setDtype(v) {   // restore a saved choice
  if (!v || v === 'auto') { dtypeMode = 'auto'; return; }
  if (sel && (sel.document_type === v || sel.title === v)) { dtypeMode = 'pick'; return; }
  dtypeMode = 'other'; $('#dtypeOther').value = v;
}
let sugBusy = false, sugTimer = null;
// Analyse the case files automatically (once per set of files and side) so the dropdown fits the case.
function autoSuggest() {
  clearTimeout(sugTimer);
  if (!hasDocs() || aiFor(role().id) || sugBusy || Object.keys(typeof ocrBusy === 'object' ? ocrBusy : {}).length) return;
  if (!(cfg.keys[cfg.generator] || server.envKeys?.[cfg.generator])) return;
  sugTimer = setTimeout(() => suggestDrafts(true), 300);
}
const roleLabel = () => (role().id ? `${role().name} (${role().sub})` : '');
function sampleBundle(limit = 90000) {
  const ds = usableDocs(), per = Math.max(4000, Math.floor(limit / Math.max(1, ds.length)));
  return ds.map((d, i) => `<file index="${i + 1}" name="${d.name.replace(/"/g, '')}"${d.label ? ` type="${d.label}"` : ''}>\n${d.text.length > per ? d.text.slice(0, per) + `\n[... ${fmt(d.text.length - per)} more characters not shown]` : d.text}\n</file>`).join('\n\n');
}
function renderRole() {
  const R = role();
  $('#role').innerHTML = ROLES.map(r => `<option value="${r.id}" ${r.id === R.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
  $('#roleSub').textContent = R.sub;
  const ai = aiFor(R.id), list = sugList();
  const counts = Object.fromEntries(CATS.map(c => [c, list.filter(x => x.category === c).length]));
  if (!SHOW_CATEGORY_CHIPS) sugCat = 'All';
  $('#cats').hidden = !SHOW_CATEGORY_CHIPS;
  $('#cats').innerHTML = !SHOW_CATEGORY_CHIPS ? '' : ['All', ...CATS].map(c => `<button type="button" class="chip cat ${sugCat === c ? 'on' : ''}" data-cat="${esc(c)}" aria-pressed="${sugCat === c}" ${c !== 'All' && !counts[c] ? 'disabled' : ''}>${c === 'All' ? 'All' : `<span aria-hidden="true">${CAT_ICON[c]}</span> ${esc(c)}`}${c !== 'All' && counts[c] ? ` <small>${counts[c]}</small>` : ''}</button>`).join('');
  const shown = list.filter(x => sugCat === 'All' || x.category === sugCat);
  const isSel = x => sel && sel.title === x.title;
  $('#sugList').innerHTML = shown.map((x, i) => `<li><button type="button" class="sug-item ${isSel(x) ? 'on' : ''}" data-sug="${list.indexOf(x)}" aria-pressed="${isSel(x)}">
      <span class="sug-ic" aria-hidden="true">${CAT_ICON[x.category] || '✎'}</span>
      <span class="sug-t"><b>${esc(x.title)}</b><small>${[x.starter && SHOW_CATEGORY_CHIPS ? 'Starter' : '', SHOW_CATEGORY_CHIPS ? esc(x.category) : '', esc(x.provision || ''), esc(x.why || '')].filter(Boolean).join(' · ')}</small></span></button></li>`).join('') || '<li class="status">No suggestions in this category.</li>';
  $('#caseInfo').innerHTML = ai ? `<div class="case-info"><span class="tag">From the case files · ${esc(ai.model || '')}</span>${ai.case_type ? `<span><b>Case:</b> ${esc(ai.case_type)}</span>` : ''}${ai.court ? `<span><b>Court:</b> ${esc(ai.court)}</span>` : ''}${ai.stage ? `<span><b>Stage:</b> ${esc(ai.stage)}</span>` : ''}${ai.summary ? `<p>${esc(ai.summary)}</p>` : ''}</div>`
    : `<p class="sum" style="margin:0">Starter list for ${R.id ? 'the ' + esc(R.name.toLowerCase()) : 'any side'}. ${hasDocs() ? 'Click <b>Suggest from case files</b> for drafts that fit this case, court and stage.' : 'Upload case files in Step 1 to get suggestions that fit the case.'}</p>`;
  $('#sugBtn').disabled = !hasDocs();
  const est = hasDocs() ? costInr(model(cfg.generator), { input: estTokens(sampleBundle()) + 900, output: 2500, calls: 1 }) : null;
  $('#sugBtn').textContent = ai ? 'Refresh suggestions' : 'Suggest from case files';
  $('#sugBtn').title = est != null ? `About ${inr(est)} with ${NAME(cfg.generator)}` : '';
  $('#selDraft').innerHTML = sel ? `<span class="chip on">Selected: ${esc(sel.title)}</span> <button type="button" class="sm ghost" id="clearSel">Clear</button>` : '';
  if (sel) $('#clearSel').onclick = () => { sel = null; store.set('jx.sel', null); dtypeMode = 'auto'; saveDraft(); renderRole(); renderEstimate(); };
  $$('[data-cat]').forEach(b => b.onclick = () => { sugCat = b.dataset.cat; renderRole(); });
  $$('[data-sug]').forEach(b => b.onclick = () => pickSuggestion(list[Number(b.dataset.sug)]));
  renderDtype();
}
async function suggestDrafts(auto = false) {
  if (!hasDocs()) return toast('Upload case files in Step 1 first.');
  if (sugBusy) return;
  const R = role(), st = $('#sugStatus'), btn = $('#sugBtn'); btn.disabled = true; sugBusy = true; renderDtype();
  const sig = filesSig();
  st.className = 'status'; st.innerHTML = `<span class="spin"></span> ${esc(NAME(cfg.generator))} is reading the case files and suggesting drafts for ${R.id ? 'the ' + esc(R.name.toLowerCase()) : 'this case'}…`;
  try {
    const r = await api('/api/suggest', { provider: cfg.generator, cfg, material: sampleBundle(), files: usableDocs().map(d => ({ name: d.name, label: d.label || '' })), role: R.id, roleLabel: roleLabel(), jurisdiction: $('#jur').value.trim() });
    sugAI[R.id] = { items: r.suggestions || [], case_type: r.case_type, court: r.court, stage: r.stage, summary: r.summary, model: r.model, at: Date.now(), sig }; store.set('jx.sug', sugAI);
    if (r.court && !$('#jur').value.trim()) { /* leave jurisdiction to the user */ }
    const br = costBreak(r.model, r.usage); costs.suggest = { inr: br?.total ?? null, br: addBreak(costs.suggest?.br || null, br), model: r.model }; costs.suggest.inr = costs.suggest.br?.total ?? null; saveCosts(); renderCostBar();
    st.className = 'status ok'; st.textContent = `${auto ? 'Case files analysed: ' : ''}${(r.suggestions || []).length} drafts suggested in ${(r.ms / 1000).toFixed(1)} s · cost ${inr(br?.total)}. Pick one here or in "Document to draft".`;
    sugCat = 'All';
  } catch (e) { st.className = 'status err'; st.textContent = (auto ? 'Could not analyse the case files: ' : '') + e.message; }
  sugBusy = false; btn.disabled = !hasDocs(); renderRole();
}
async function pickSuggestion(x, build = true) {
  if (!x) return;
  sel = x; store.set('jx.sel', sel); dtypeMode = 'pick';
  saveDraft(); renderRole(); renderEstimate();
  if (!build) return;
  if (hasDocs()) return generatePrompt();
  if (!$('#prompt').value.trim()) {
    $('#prompt').value = `Draft: ${x.title}.\n\nFacts of the case: [add the parties, dates, FIR or case number, court and what happened, or upload the case files in Step 1 and click the suggestion again]\n\nRelief or outcome sought: [ ]\n\nAnything that must be included or avoided: [ ]`;
    saveDraft(); toast('Template instruction added. Fill in the facts.');
  } else toast('Your instruction is kept; the side and document type are added to it automatically.');
  renderEstimate();
}

// ---------- Step 2: instruction ----------
function renderGenSelect() {
  $('#genModel').innerHTML = PROVIDERS.map(p => `<option value="${p.id}" ${cfg.generator === p.id ? 'selected' : ''}>${p.name} · ${esc(model(p.id))}</option>`).join('');
}
function chunkBar(n, done, running) {
  $('#chunkBar').innerHTML = n > 1 ? `<div class="chunks" aria-label="Chunks read">${Array.from({ length: n }, (_, i) => `<i class="${i < done ? 'done' : running.includes(i) ? 'run' : ''}"></i>`).join('')}</div>` : '';
}
async function generatePrompt() {
  if (!hasDocs()) return;
  const provider = $('#genModel').value; cfg.generator = provider; saveCfg();
  const btn = $('#genPrompt'); btn.disabled = true;
  const ps = $('#promptStatus'); ps.className = 'status';
  const ds = usableDocs(), multi = ds.length > 1;
  const files = ds.map(d => ({ name: d.name, label: d.label || '' }));
  const base = { provider, cfg, fileName: docTitle(), files, roleNote: roleNote(), sourceNote: sourceNote(), docType: dtypeValue(), jurisdiction: $('#jur').value.trim(), guidance: $('#guide').value.trim() };
  try {
    const all = bundleText();
    let material = multi ? ds.map((d, i) => `<file index="${i + 1}" name="${d.name.replace(/"/g, '')}"${d.label ? ` type="${d.label}"` : ''}>\n${d.text}\n</file>`).join('\n\n') : all, isFacts = false; const used = [];
    if (all.length > SINGLE_PASS) {
      // Chunk every file on its own, so each fact can be traced back to its file.
      const tasks = ds.flatMap(d => { const ch = chunkText(d.text); return ch.map((c, k) => ({ d, chunk: c, index: k + 1, total: ch.length })); });
      const facts = new Array(tasks.length); let done = 0; const running = [];
      chunkBar(tasks.length, 0, []);
      let next = 0;
      const worker = async () => {
        while (next < tasks.length) {
          const i = next++, t = tasks[i]; running.push(i); chunkBar(tasks.length, done, running);
          ps.innerHTML = `<span class="spin"></span> Reading part ${done + 1} of ${tasks.length}${multi ? ` (${esc(t.d.name)})` : ''} with ${esc(NAME(provider))}…`;
          const r = await api('/api/extract', { ...base, fileName: t.d.name, fileLabel: t.d.label, chunk: t.chunk, index: t.index, total: t.total });
          used.push(costBreak(r._model, r._usage));
          facts[i] = { ...r, src: t.d.name }; done++; running.splice(running.indexOf(i), 1); chunkBar(tasks.length, done, running);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, tasks.length) }, worker));
      const tag = (f, x) => (multi ? `[Source: ${f.src}] ${x}` : x);
      const all2 = k => [...new Set(facts.flatMap(f => (f[k] || []).map(x => tag(f, x))))];
      material = ['PARTIES:', ...all2('parties'), '', 'DOCUMENT KIND HINTS:', ...all2('document_kind_hints'), '', 'JURISDICTION HINTS:', ...all2('jurisdiction_hints'), '', 'FACTS:', ...all2('facts')].join('\n');
      isFacts = true;
    } else chunkBar(0, 0, []);
    ps.innerHTML = `<span class="spin"></span> Writing the drafting instruction${multi ? ` from ${ds.length} files` : ''}…`;
    const r = await api('/api/prompt', { ...base, material, isFacts });
    $('#prompt').value = r.instruction || '';
    if (r.jurisdiction && !$('#jur').value.trim()) $('#jur').value = r.jurisdiction;
    const chips = (title, list, cls) => (list || []).length ? `<div class="lbl">${title}</div><div class="chips">${list.map(m => `<span class="chip ${cls}">${esc(m)}</span>`).join('')}</div>` : '';
    $('#missing').innerHTML = chips('Where the files disagree (check before drafting)', r.conflicts, 'conflict') + chips('Missing from the documents (the drafts will leave these blank)', r.missing_information, 'miss');
    lastGen = { docType: r.document_type || '', model: r.model };
    used.push(costBreak(r.model, r.usage));
    const ib = used.reduce(addBreak, null);
    costs = { suggest: costs.suggest || null, instruction: { inr: ib?.total ?? null, br: ib, model: r.model, parts: used.length }, drafts: {}, judging: null }; saveCosts();
    $('#instrCost').textContent = 'Instruction cost: ' + breakText(ib);
    ps.className = 'status ok'; ps.textContent = `Instruction written by ${NAME(provider)} (${r.model}) from ${multi ? ds.length + ' files' : 'the document'} in ${(r.ms / 1000).toFixed(1)} s${r.document_type ? ' · ' + r.document_type : ''} · cost ${inr(costs.instruction.inr)}${used.length > 1 ? ` (${used.length} calls)` : ''}. Review and edit it before generating drafts.`;
    renderCostBar();
    saveDraft();
  } catch (e) { ps.className = 'status err'; ps.textContent = e.message; }
  btn.disabled = false;
}
let lastGen = {};
function promptMeta() { const t = $('#prompt').value; $('#promptMeta').textContent = t ? `${fmt(words(t))} words` : ''; }
function fullInstruction() {
  let t = $('#prompt').value.trim();
  const rn = roleNote(); if (rn) t = `${rn}\n\n${t}`;
  const j = $('#jur').value.trim(); if (j) t = `Jurisdiction: ${j}\n\n${t}`;
  if (cfg.attachDoc && hasDocs()) t += usableDocs().length > 1 ? `\n\n--- Case files (${usableDocs().length}) ---\n${bundleText()}` : `\n\n--- Reference document: ${docs.find(usable).name} ---\n${bundleText()}`;
  const sn = sourceNote(); if (sn) t += `\n\n${sn}`;
  const ln = languageNote(); if (ln) t += `\n\n${ln}`;
  return t;
}

// ---------- Step 3: drafts ----------
function renderCols() {
  const d = store.get('jx.draft', {});
  $('#drafts').innerHTML = SOURCES.map(s => s.paste ? `
    <div class="dcol jx" id="c-${s.id}">
      <div class="dhead"><div class="dtitle"><h3><img class="logo-light" src="brand/jurinex-logo.png" alt="Jurinex"><img class="logo-dark" src="brand/jurinex-logo-dark.png" alt="Jurinex"></h3></div>
        <div class="status">Paste the draft Jurinex produced for the same instruction.</div></div>
      <textarea id="t-${s.id}" aria-label="Jurinex draft" placeholder="Paste Jurinex output here">${esc(d[s.id] || '')}</textarea>
      <div class="dfoot"><span class="st" id="s-${s.id}"></span><span class="row" style="gap:4px"><button class="sm ghost" data-view="${s.id}">Expand</button><button class="sm ghost" data-copy="${s.id}">Copy</button><button class="sm" data-dl="${s.id}">Download</button></span><div class="costline" id="cb-${s.id}"></div></div>
    </div>` : `
    <div class="dcol ${cfg.include[s.id] === false ? 'off' : ''}" id="c-${s.id}">
      <div class="dhead"><div class="dtitle"><h3><span class="pdot" style="background:${s.color}"></span>${s.name}<span class="status" style="font-weight:400">${s.maker}</span></h3>
        <label class="switch" title="Include in this run"><input type="checkbox" data-inc="${s.id}" ${cfg.include[s.id] !== false ? 'checked' : ''}><span class="status">Use</span></label></div>
        <select data-model="${s.id}" aria-label="${s.name} model">${catalog(s.id).map(m => `<option ${m === model(s.id) ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></div>
      <textarea id="t-${s.id}" aria-label="${s.name} draft" placeholder="The ${s.name} draft appears here. You can also paste or edit.">${esc(d[s.id] || '')}</textarea>
      <div class="dfoot"><span class="st" id="s-${s.id}"></span><span class="row" style="gap:4px"><button class="sm ghost" data-view="${s.id}">Expand</button><button class="sm ghost" data-copy="${s.id}">Copy</button><button class="sm" data-dl="${s.id}">Download</button></span><div class="costline" id="cb-${s.id}"></div></div>
    </div>`).join('');
  SOURCES.forEach(s => { $('#t-' + s.id).addEventListener('input', () => { saveDraft(); wordStat(s.id); }); wordStat(s.id); });
  $$('[data-model]').forEach(el => el.onchange = () => { cfg.models[el.dataset.model] = el.value; saveCfg(); renderGenSelect(); renderJudges(); renderEstimate(); renderDoc(); });
  $$('[data-inc]').forEach(el => el.onchange = () => { cfg.include[el.dataset.inc] = el.checked; saveCfg(); $('#c-' + el.dataset.inc).classList.toggle('off', !el.checked); renderEstimate(); renderDoc(); });
  $$('[data-view]').forEach(el => el.onclick = () => openReader(NAME(el.dataset.view) + ' draft', $('#t-' + el.dataset.view).value));
  $$('[data-copy]').forEach(el => el.onclick = () => copy($('#t-' + el.dataset.copy).value));
  $$('[data-dl]').forEach(el => el.onclick = () => openDownload(el.dataset.dl));
}
function wordStat(id) {
  const st = $('#s-' + id); if (!st || st.dataset.busy) return;
  const t = $('#t-' + id).value; const m = meta[id];
  st.className = 'st' + (m?.truncated ? ' err' : '');
  st.textContent = t ? `${fmt(words(t))} words` + (m ? ` · ${(m.ms / 1000).toFixed(0)} s` : '')
    + (m?.continued && !m.truncated ? ` · hit the output limit, continued ${m.continued}× automatically` : '')
    + (m?.truncated ? ` · still cut off after ${m.continued || 0} automatic continuation(s); check the end before scoring` : '')
    + (m?.servedBy && m.servedBy !== m.model ? ` · answered by ${m.servedBy}` : '')
    + (m?.note ? ' · ' + m.note : '')
    : '';
  const cb = $('#cb-' + id); if (cb) cb.innerHTML = id === 'jurinex' ? (cfg.jurinexInr ? `Jurinex cost per draft (from Settings): <b>${inr(Number(cfg.jurinexInr))}</b>` : '') : (costs.drafts?.[id]?.br ? breakText(costs.drafts[id].br).split(' · ').map(x => `<div>${esc(x)}</div>`).join('') : '');
}
function saveDraft() {
  const d = {}; SOURCES.forEach(s => (d[s.id] = $('#t-' + s.id)?.value || ''));
  Object.assign(d, { prompt: $('#prompt').value, jur: $('#jur').value, dtype: dtypeValue(), guide: $('#guide').value });
  store.set('jx.draft', d); promptMeta(); steps(); renderEstimate();
}
async function generate() {
  const prompt = $('#prompt').value.trim();
  if (!prompt) { location.hash = '#s2'; return toast('Write or generate the instruction first.'); }
  const active = PROVIDERS.filter(p => cfg.include[p.id] !== false);
  if (!active.length) return toast('Tick at least one model.');
  $('#genBtn').disabled = true;
  await Promise.all(active.map(async p => {
    const st = $('#s-' + p.id); st.dataset.busy = 1; st.className = 'st'; st.innerHTML = `<span class="spin"></span> Drafting with ${esc(model(p.id))}…`;
    const t0 = Date.now(); const tick = setInterval(() => (st.innerHTML = `<span class="spin"></span> Drafting… ${Math.round((Date.now() - t0) / 1000)} s`), 1000);
    try {
      const d = await api('/api/generate', { provider: p.id, prompt, jurisdiction: $('#jur').value.trim(), system: cfg.system, cfg, roleNote: roleNote(), sourceNote: sourceNote(), references: cfg.attachDoc ? usableDocs().map(d => ({ name: d.name, label: d.label, text: d.text })) : [], languageNote: languageNote() });
      $('#t-' + p.id).value = d.text; meta[p.id] = { model: d.model, ms: d.ms, usage: d.usage, truncated: d.truncated, continued: d.continued, servedBy: d.servedBy, note: d.note };
      const db = costBreak(d.model, d.usage);
      costs.drafts[p.id] = { inr: db?.total ?? null, br: db, model: d.model, usage: d.usage }; saveCosts();
      delete st.dataset.busy; wordStat(p.id); if (!d.truncated) st.className = 'st ok';
    } catch (e) { delete st.dataset.busy; st.className = 'st err'; st.textContent = e.message; }
    clearInterval(tick);
  }));
  saveDraft(); renderCostBar(); $('#genBtn').disabled = false;
}

// ---------- cost estimate (before generating) ----------
function estimateRange(model, inTok, outLow, outHigh) {
  const lo = costInr(model, { input: inTok, output: outLow, calls: 1 }), hi = costInr(model, { input: inTok, output: outHigh, calls: 1 });
  return lo == null ? null : [lo, hi];
}
const rangeTxt = r => (r ? `${inr(r[0])} – ${inr(r[1])}` : 'no price set');
function renderEstimate() {
  const words = Math.max(500, Number($('#estWords')?.value) || cfg.estWords || 4000);
  const inTok = estTokens($('#prompt').value + $('#jur').value + roleNote() + sourceNote() + languageNote() + (cfg.attachDoc ? bundleText() : '')) + (server.draftSystemTokens || 150);
  const ref = cfg.attachDoc && hasDocs();
  const outLow = Math.round(words * outTpw()), outHigh = Math.round(outLow * 2.5);   // high end allows for heavy thinking
  const active = PROVIDERS.filter(p => cfg.include[p.id] !== false);
  const rows = active.map(p => { const m = model(p.id); const lo = costBreak(m, { input: inTok, output: outLow, calls: 1 }), hi = costBreak(m, { input: inTok, output: outHigh, calls: 1 }); return { p, m, lo, hi }; });
  const ok = rows.length && rows.every(x => x.lo.total != null);
  const sum = k => rows.reduce((a, x) => a + (x[k].total || 0), 0), sumIn = rows.reduce((a, x) => a + (x.lo.inInr || 0), 0);
  $('#estimate').innerHTML = `<div class="est">
    <div class="est-in"><label for="estWords">Expected draft length</label><div class="row" style="gap:6px;flex-wrap:nowrap"><input id="estWords" type="number" min="500" step="500" value="${words}" style="width:110px"><span class="status">words${bilingual() ? ' per language' : ''}</span></div></div>
    <div class="est-tot"><div class="k" style="margin:0">Estimated for ${rows.length} draft${rows.length === 1 ? '' : 's'}</div><div class="big">${ok ? `${inr(sum('lo'))} – ${inr(sum('hi'))}` : '–'}</div><div class="sum">${ok ? `input ${inr(sumIn)}, output ${inr(sum('lo') - sumIn)}–${inr(sum('hi') - sumIn)}. ` : ''}${ref ? 'Document attached. ' : ''}${lang().id !== 'en' ? `${esc(lang().name)}${bilingual() ? ' + English' : ''}: about ${outTpw().toFixed(1)} tokens per word. ` : ''}The high end allows for heavy thinking, billed at the output rate.</div></div>
    <div class="scroll est-tbl"><table class="costs est-t"><thead><tr><th>Model</th><th>Input</th><th>Output incl. thinking</th><th>Total</th></tr></thead><tbody>${rows.map(x => x.lo.total == null
      ? `<tr><td><span class="pdot" style="background:${x.p.color}"></span> <b>${x.p.name}</b> <span class="status">${esc(x.m)}</span></td><td colspan="3" class="sum">no price set in Settings</td></tr>`
      : `<tr><td><span class="pdot" style="background:${x.p.color}"></span> <b>${x.p.name}</b> <span class="status">${esc(x.m)}</span></td><td>${tok(inTok)} tok · ${inr(x.lo.inInr)}</td><td>${tok(outLow)}–${tok(outHigh)} tok · ${inr(x.lo.outInr)}–${inr(x.hi.outInr)}</td><td><b>${inr(x.lo.total)}–${inr(x.hi.total)}</b></td></tr>`).join('')}</tbody></table></div></div>`;
  $('#estWords').onchange = e => { cfg.estWords = Number(e.target.value) || 4000; saveCfg(); renderEstimate(); };
  renderJudgeEstimate();
}
function renderJudgeEstimate() {
  clearTimeout(renderJudgeEstimate.t); renderJudgeEstimate.t = setTimeout(() => { try { renderCiteRow(); } catch {} }, 300);
  const all = SOURCES.map(s => $('#t-' + s.id)?.value || '').join('\n'), chars = all.trim().length;
  const inTok = estTokens(all + $('#prompt').value + languageNote() + sourceNote() + (judgesReadSources() ? sampleBundle(60000) : '')) + 2500;
  const rs = cfg.judges.map(j => estimateRange(model(j), inTok, 4000, 12000));
  const ins = cfg.judges.reduce((a, j) => a + (costBreak(model(j), { input: inTok, output: 0, calls: 1 }).inInr || 0), 0);
  const el = $('#judgeEst'); if (!el) return;
  el.textContent = !chars ? '' : rs.every(Boolean) && rs.length ? `Est. ${rangeTxt([rs.reduce((a, r) => a + r[0], 0), rs.reduce((a, r) => a + r[1], 0)])} (input ${inr(ins)})` : 'Est. –';
}
function renderCostBar() {
  const t = runTotal(); const el = $('#runCost'); if (!el) return;
  const b = [costs.suggest?.br, costs.instruction?.br, ...Object.values(costs.drafts || {}).map(d => d?.br)].reduce(addBreak, null);
  el.textContent = t == null ? '' : `Spent so far: ${inr(t)}` + (b?.total != null ? ` (input ${inr(b.inInr)}, output ${inr(b.outInr)}${b.thinkInr != null ? `, thinking ${inr(b.thinkInr)}` : ''})` : '');
}

// ---------- Step 4: judging ----------
function renderJudges() {
  $('#judgeBoxes').innerHTML = PROVIDERS.map(p => `<label class="switch" title="${esc(model(p.id))}"><input type="checkbox" data-judge="${p.id}" ${cfg.judges.includes(p.id) ? 'checked' : ''}>${p.name}</label>`).join('');
  $$('[data-judge]').forEach(el => el.onchange = () => { cfg.judges = PROVIDERS.filter(p => $(`[data-judge="${p.id}"]`).checked).map(p => p.id); saveCfg(); renderJudgeEstimate(); });
}
async function judge() {
  const entries = SOURCES.filter(s => s.paste || cfg.include[s.id] !== false)
    .map(s => ({ source: s.id, model: s.paste ? 'Jurinex' : (meta[s.id]?.model || model(s.id)), text: $('#t-' + s.id).value.trim() })).filter(e => e.text);
  if (!entries.find(e => e.source === 'jurinex')) { location.hash = '#s3'; return toast('Paste the Jurinex draft first.'); }
  if (entries.length < 2) return toast('Need at least one other draft to compare against.');
  if (!cfg.judges.length) return toast('Tick at least one judge.');
  $('#judgeBtn').disabled = true;
  const t0 = Date.now();
  const show = () => ($('#results').innerHTML = `<div class="empty"><span class="spin"></span> ${cfg.judges.length} judge(s) are scoring ${entries.length} anonymised drafts on ${rubric().length} criteria… ${Math.round((Date.now() - t0) / 1000)} s</div>`);
  let citeCheck = null, citeCost = null;
  if (citeCfg().on) {
    const cshow = () => ($('#results').innerHTML = `<div class="empty"><span class="spin"></span> Checking the citations in ${entries.length} drafts${citeCfg().by !== 'none' ? ' and verifying the cases' + (citeSearch() ? ' with web search' : '') : ''}… ${Math.round((Date.now() - t0) / 1000)} s</div>`);
    cshow(); const ct = setInterval(cshow, 1000);
    try {
      const prov = citeProvider();
      const cr = await api('/api/cites', { entries, instruction: $('#prompt').value + '\n' + (hasDocs() ? sampleBundle(20000) : ''), provider: prov, search: citeSearch(), cfg });
      const br = cr.usage ? costBreak(cr.verifier.model, { ...cr.usage, searchPrice: cr.searchPrice }) : null;
      citeCost = br ? { inr: br.total, br, model: cr.verifier.model } : null;
      citeCheck = { bySource: cr.bySource, era: cr.era, verifier: cr.verifier, searched: cr.searched, error: cr.error, cases: cr.cases };
    } catch (e) { toast('Citation check failed: ' + e.message + '. Judging without it.'); }
    clearInterval(ct);
  }
  show(); const tick = setInterval(show, 1000);
  try {
    const res = await api('/api/judge', { prompt: $('#prompt').value, jurisdiction: $('#jur').value, languageNote: languageNote(), roleNote: roleNote(), sourceNote: sourceNote(), sources: judgesReadSources() ? sampleBundle(60000) : '', language: lang().name + (bilingual() ? ' + English' : ''), entries, judges: cfg.judges, rubric: rubric(), cfg, citeCheck: citeCheck ? { bySource: citeCheck.bySource, searched: citeCheck.searched } : null });
    const jc = res.judges.filter(j => j.usage).map(j => { const br = costBreak(j.model, j.usage); return { judge: j.judge, model: j.model, inr: br?.total ?? null, br }; });
    const jb = jc.map(j => j.br).reduce(addBreak, null);
    costs.judging = { inr: jb?.total ?? null, br: jb, judges: jc }; saveCosts();
    const dk = Object.entries(costs.drafts).filter(([k]) => entries.some(e => e.source === k));
    const runCosts = { instruction: costs.instruction?.inr ?? null, instructionBr: costs.instruction?.br || null, drafts: Object.fromEntries(dk.map(([k, v]) => [k, v?.inr ?? null])), draftsBr: Object.fromEntries(dk.map(([k, v]) => [k, v?.br || null])), judging: costs.judging.inr, judgingBr: jb, judges: jc, usdInr: usdInr(), jurinexPerDraft: Number(cfg.jurinexInr) || null };
    if (costs.suggest?.br) Object.assign(runCosts, { suggest: costs.suggest.inr, suggestBr: costs.suggest.br });
    if (citeCost) Object.assign(runCosts, { cites: citeCost.inr, citesBr: citeCost.br, citesModel: citeCost.model });
    runCosts.totalBr = [runCosts.suggestBr, runCosts.instructionBr, ...Object.values(runCosts.draftsBr), runCosts.citesBr, jb].reduce(addBreak, null);
    runCosts.total = runCosts.totalBr?.total ?? sumCost([runCosts.suggest, runCosts.instruction, ...Object.values(runCosts.drafts), runCosts.cites, runCosts.judging]);
    lastResult = { costs: runCosts, at: new Date().toLocaleString('en-IN'), prompt: $('#prompt').value, jurisdiction: $('#jur').value, language: lang().id === 'en' ? 'English' : lang().name + (bilingual() ? ' + English' : ''), docType: lastGen.docType || (dtypeValue() === 'auto' ? '' : dtypeValue()), role: role().id ? role().name : '', sourceLanguages: sourceLangs(), judgesReadSources: judgesReadSources(), draftType: sel?.title || (lastGen.docType || ''), draftCategory: sel?.category || '', sourceDoc: docTitle(), sourceDocs: docs.map(d => ({ name: d.name, label: d.label || '', type: d.type, pages: d.pages || null, words: words(d.text) })), entries, meta, ...res, citeCheck };
    clearInterval(tick); renderResults(lastResult);
    api('/api/runs', lastResult).then(() => toast('Saved to History')).catch(() => {});
    const failed = res.judges.filter(j => j.error);
    if (failed.length) toast(`${failed.length} judge(s) failed: ${failed.map(f => NAME(f.judge)).join(', ')}`);
  } catch (e) { clearInterval(tick); $('#results').innerHTML = `<div class="empty" style="color:var(--red-ink)">${esc(e.message)}</div>`; }
  $('#judgeBtn').disabled = false; steps();
}

const list = (t, a) => (a.length ? `<div class="k">${t}</div><ul>${a.slice(0, 8).map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
const uniq = a => [...new Set(a.filter(Boolean))];
const ordinal = n => n + (['th', 'st', 'nd', 'rd'][n] || 'th');
const dot = id => { const p = PROVIDERS.find(x => x.id === id); return p ? `<span class="pdot" style="background:${p.color}"></span>` : '<img src="brand/jurinex-icon.png" alt="" style="width:16px;height:16px;border-radius:4px">'; };

function renderResults(r) {
  const rb = r.rubric, best = {}, worst = {};
  rb.forEach(c => { const v = r.results.map(x => x.scores[c.id]); best[c.id] = Math.max(...v); worst[c.id] = Math.min(...v); });
  const jx = r.results.find(x => x.source === 'jurinex'), top = r.results[0];
  const rival = r.results.filter(x => x.source !== 'jurinex')[0];
  const delta = jx && rival ? jx.total - rival.total : 0;
  const headline = !jx ? 'Results' : jx.rank === 1 ? `Jurinex ranks first, ${delta.toFixed(1)} points ahead of ${NAME(rival.source)}` : `Jurinex ranks ${ordinal(jx.rank)} of ${r.results.length}, ${Math.abs(delta).toFixed(1)} points behind ${NAME(top.source)}`;
  const gaps = jx ? rb.map(c => { const b = r.results.filter(x => x.source !== 'jurinex').sort((a, b) => b.scores[c.id] - a.scores[c.id])[0]; return { c, d: jx.scores[c.id] - (b?.scores[c.id] ?? 0), by: b }; }).sort((a, b) => a.d - b.d) : [];
  const jn = jx?.perJudge || [];
  const okJ = r.judges.filter(j => !j.error);
  const tint = v => `background:color-mix(in srgb, var(--char) ${Math.round(Math.max(0, v - 4) * 3)}%, transparent)`;
  $('#results').innerHTML = `
    <p class="headline">${esc(headline)}</p>
    <p class="lede">Weighted score out of 100, averaged over ${okJ.length} judge(s): ${okJ.map(j => esc(NAME(j.judge) + ' (' + j.model + ')')).join(', ')}. ${esc(r.at)}${r.sourceDoc ? ' · source: ' + esc(r.sourceDoc) : ''}.</p>
    <div class="board">${r.results.map(x => `
      <div class="rank ${x.source === 'jurinex' ? 'jx' : ''} ${x.rank === 1 ? 'first' : ''}"><div class="n">${x.rank}</div>
        <div class="who"><b>${dot(x.source)}${esc(NAME(x.source))}</b><small>${esc(x.model || '')}${draftCostLabel(r, x.source)}</small></div>
        <div class="bar"><i style="width:${x.total.toFixed(1)}%"></i></div><div class="tot">${x.total.toFixed(1)}</div></div>`).join('')}</div>
    ${r.costs ? costSummary(r) : ''}
    <div class="scroll"><table class="matrix"><thead><tr><th>Draft</th>${rb.map(c => `<th title="${esc(c.guide)}">${esc(c.name)}<br><span style="opacity:.7">${c.weight}%</span></th>`).join('')}<th>Total</th></tr></thead>
      <tbody>${r.results.map(x => `<tr class="${x.source === 'jurinex' ? 'jx' : ''}"><td>${esc(NAME(x.source))}</td>${rb.map(c => { const v = x.scores[c.id]; return `<td class="c ${v === best[c.id] ? 'hi' : v === worst[c.id] && best[c.id] !== worst[c.id] ? 'lo' : ''}" style="${tint(v)}"><span>${v.toFixed(1)}</span></td>`; }).join('')}<td class="hi">${x.total.toFixed(1)}</td></tr>`).join('')}</tbody></table></div>
    ${jx ? `<div class="gap"><h3>Where Jurinex should improve</h3>
      <div><div class="k">Criteria behind the best model</div><ul>${gaps.filter(g => g.d < 0).map(g => `<li><b>${esc(g.c.name)}</b>: ${Math.abs(g.d).toFixed(1)} below ${esc(NAME(g.by.source))}</li>`).join('') || '<li>Jurinex matches or beats every model on every criterion.</li>'}</ul></div>
      <div>${list('Missing clauses flagged', uniq(jn.flatMap(n => n.missing))) || '<div class="k">Missing clauses flagged</div><ul><li>None</li></ul>'}${list('Citation issues flagged', uniq(jn.flatMap(n => n.citationIssues)))}</div>
      <div>${list('Weaknesses', uniq(jn.flatMap(n => n.weaknesses)))}</div></div>` : ''}
    <div class="notes">${r.results.map(x => `<div class="note"><h3 style="display:flex;gap:8px;align-items:center;${x.source === 'jurinex' ? 'color:var(--red-ink)' : ''}">${dot(x.source)}${esc(NAME(x.source))} · ${x.total.toFixed(1)}</h3>
      ${x.perJudge.map(p => `<div class="k">Judge ${esc(NAME(p.judge))} · ${p.total.toFixed(1)}</div><div style="font-size:14px">${esc(p.verdict)}</div>`).join('')}
      ${list('Strengths', uniq(x.perJudge.flatMap(p => p.strengths)))}${list('Weaknesses', uniq(x.perJudge.flatMap(p => p.weaknesses)))}</div>`).join('')}</div>
    <details><summary>Judge summaries and blind labels</summary>${r.judges.map(j => `<p><b>${esc(NAME(j.judge))}</b>: ${esc(j.error || j.summary || '')}</p>`).join('')}<p class="status">Labels used: ${Object.entries(r.labels).map(([l, s]) => esc(l + ' = ' + NAME(s))).join(', ')}</p></details>
    ${citeSection(r)}
    <div class="row" style="margin-top:14px"><button class="red" id="pdfRep">Download PDF report</button><button id="cpCsv">Copy as CSV</button><button id="cpJson">Copy full JSON</button></div>`;
  $('#cpCsv').onclick = () => copy(toCsv(r), 'CSV copied. Paste it into Excel.'); $('#cpJson').onclick = () => copy(JSON.stringify(r, null, 2));
  $('#pdfRep').onclick = () => openReport([r]);
  $('#s4').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
function draftCostLabel(r, src) {
  if (!r.costs) return '';
  const v = src === 'jurinex' ? r.costs.jurinexPerDraft : r.costs.drafts?.[src];
  return v == null ? (src === 'jurinex' ? ' · cost: set in Settings' : '') : ` · ${inr(v)} to draft`;
}
function costSummary(r) {
  const c = r.costs;
  const per = r.results.map(x => ({ x, v: x.source === 'jurinex' ? c.jurinexPerDraft : c.drafts?.[x.source] })).filter(o => o.v != null && o.v > 0)
    .map(o => `<span class="chip">${esc(NAME(o.x.source))}: ${inr(o.v)} · ${(o.x.total / o.v).toFixed(1)} points per ₹</span>`).join(' ');
  const rows = [];
  if (c.suggestBr) rows.push(['Suggesting drafts', c.suggestBr, c.suggest]);
  if (c.instructionBr || c.instruction != null) rows.push(['Writing the instruction', c.instructionBr, c.instruction]);
  for (const [k, v] of Object.entries(c.drafts || {})) rows.push([`${NAME(k)} draft`, c.draftsBr?.[k], v]);
  if (c.jurinexPerDraft) rows.push(['Jurinex draft (from Settings)', null, c.jurinexPerDraft, true]);
  if (c.citesBr) rows.push([`Checking citations${c.citesBr.searches ? ` (${c.citesBr.searches} web searches ${inr(c.citesBr.searchInr)})` : ''}`, c.citesBr, c.cites]);
  for (const j of c.judges || []) rows.push([`Judging by ${NAME(j.judge)}`, j.br, j.inr]);
  const cell = (n, v) => `<td>${tok(n)}</td><td>${inr(v)}</td>`;
  const tr = ([label, b, total, extra], cls = '') => `<tr class="${cls}"><td>${esc(label)}</td>${b ? cell(b.inTok, b.inInr) + cell(b.outTok, b.outInr) + (b.thinkUnknown && !b.thinkTok ? '<td colspan="2" class="sum">in output</td>' : cell(b.thinkTok, b.thinkInr)) : '<td></td><td></td><td></td><td></td><td></td><td></td>'}<td><b>${inr(b?.total ?? total)}</b>${extra ? ' <span class="sum">not in total</span>' : ''}</td></tr>`;
  return `<div class="cost-sum"><div><div class="k" style="margin:0">This run cost</div><div class="big">${inr(c.total)}</div><div class="sum">at ₹${c.usdInr} per US$</div></div>
    <div class="cost-parts">${c.totalBr ? `<span>Input <b>${inr(c.totalBr.inInr)}</b></span><span>Output <b>${inr(c.totalBr.outInr)}</b></span><span>Thinking <b>${inr(c.totalBr.thinkInr)}</b> (billed at the output rate${c.totalBr.thinkUnknown ? '; where not reported it is inside output' : ''})</span>` : `<span>Instruction <b>${inr(c.instruction)}</b></span><span>Drafts <b>${inr(sumCost(Object.values(c.drafts || {})))}</b></span><span>Judging <b>${inr(c.judging)}</b></span>`}</div>
    ${c.totalBr ? `<div class="scroll" style="grid-column:1/-1"><table class="costs"><thead><tr><th>Step</th><th>Input tokens</th><th>Input ₹</th><th>Output tokens</th><th>Output ₹</th><th>Thinking tokens</th><th>Thinking ₹</th><th>Total ₹</th></tr></thead><tbody>${rows.map(x => tr(x)).join('')}${tr(['Total', c.totalBr, c.total], 'tot')}</tbody></table></div>
    <p class="sum" style="grid-column:1/-1;margin:0">Thinking tokens are the model's hidden reasoning; providers bill them at the output price. Where a provider does not report them separately, they are counted in output.</p>` : ''}
    ${per ? `<div class="chips" style="grid-column:1/-1">${per}</div>` : ''}</div>`;
}
const csvCost = (r, src) => { const b = r.costs?.draftsBr?.[src]; const t = src === 'jurinex' ? r.costs?.jurinexPerDraft : r.costs?.drafts?.[src]; const f = v => (v == null ? '' : typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(2)) : v); return b ? [b.inTok, b.inInr, b.outTok, b.outInr, b.thinkTok, b.thinkInr, b.total].map(f) : ['', '', '', '', '', '', f(t)]; };
const toCsv = r => [['draft', 'model', ...r.rubric.map(c => c.name), 'total', 'rank', 'input_tokens', 'input_inr', 'output_tokens', 'output_inr', 'thinking_tokens', 'thinking_inr', 'cost_inr'].join(','), ...r.results.map(x => [NAME(x.source), x.model, ...r.rubric.map(c => x.scores[c.id].toFixed(2)), x.total.toFixed(2), x.rank, ...csvCost(r, x.source)].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n');

// ---------- History ----------
async function showHistory() {
  $('#lab').hidden = true; $('#hist').hidden = false; $('#tabHist').classList.add('on'); $('#tabLab').classList.remove('on');
  const runs = await api('/api/runs').catch(() => []);
  if (!runs.length) { histRuns = []; renderGap(); return ($('#histBody').innerHTML = '<div class="empty">No runs yet. Score a set of drafts and it appears here.</div>'); }
  const jxT = runs.map(r => r.results.find(x => x.source === 'jurinex')).filter(Boolean);
  $('#histBody').innerHTML = `<p class="lede">Jurinex average across ${runs.length} run(s): <b>${(jxT.reduce((a, x) => a + x.total, 0) / (jxT.length || 1)).toFixed(1)}</b> · ranked first in <b>${jxT.filter(x => x.rank === 1).length}</b>.</p>
  <div class="scroll"><table style="min-width:1000px"><thead><tr><th>When</th><th>Document</th><th>Role / draft</th><th>Language</th><th style="text-align:left">Instruction</th><th>Jurinex</th><th>Best other</th><th>Rank</th><th>Input ₹</th><th>Output ₹</th><th>Thinking ₹</th><th>Run cost</th><th></th><th title="Tick runs to narrow the gap report and the PDF report">Pick</th></tr></thead><tbody>${runs.map((r, i) => { const jx = r.results.find(x => x.source === 'jurinex'); const o = r.results.find(x => x.source !== 'jurinex'); return `<tr><td>${esc(r.at)}</td><td title="${esc((r.sourceDocs || []).map((f, k) => `${k + 1}. ${f.name}${f.label ? ' (' + f.label + ')' : ''}`).join('\n') || r.sourceDoc || '')}">${esc(r.docType || r.sourceDoc || '')}${r.sourceDocs?.length > 1 ? `<div class="status">${r.sourceDocs.length} case files</div>` : r.sourceDocs?.length === 1 && r.docType ? `<div class="status">${esc(r.sourceDocs[0].name)}</div>` : ''}</td><td>${esc(r.role || '–')}${r.draftType ? `<div class="status">${esc(r.draftType)}</div>` : ''}</td><td>${esc(r.language || 'English')}</td><td style="text-align:left">${esc((r.prompt || '').slice(0, 90))}…</td><td>${jx ? jx.total.toFixed(1) : '–'}</td><td>${o ? esc(NAME(o.source)) + ' ' + o.total.toFixed(1) : '–'}</td><td>${jx ? jx.rank + '/' + r.results.length : '–'}</td><td>${inr(r.costs?.totalBr?.inInr)}</td><td>${inr(r.costs?.totalBr?.outInr)}</td><td>${inr(r.costs?.totalBr?.thinkInr)}</td><td><b>${r.costs ? inr(r.costs.total) : '–'}</b></td><td><button class="sm" data-i="${i}">Open</button></td><td><input type="checkbox" data-pick="${i}" aria-label="Pick this run"></td></tr>`; }).join('')}</tbody></table></div>`;
  histRuns = runs; renderGap();
  $$('#histBody [data-pick]').forEach(b => b.onchange = renderGap);
  $$('#histBody [data-i]').forEach(b => b.onclick = () => { const r = runs[b.dataset.i]; showLab(); $('#prompt').value = r.prompt; $('#jur').value = r.jurisdiction || ''; if (r.role != null) { cfg.role = (ROLES.find(x => x.name === r.role) || ROLES[0]).id; saveCfg(); renderRole(); } r.entries.forEach(e => { const t = $('#t-' + e.source); if (t) t.value = e.text; }); renderResults(r); saveDraft(); });
}
// ---------- Citation check (Step 4) ----------
const citeCfg = () => ({ on: cfg.cite?.on ?? true, by: cfg.cite?.by || 'gemini' });
const citeProvider = () => { const b = citeCfg().by; return b === 'none' ? 'none' : b.replace('-nosearch', ''); };
const citeSearch = () => !/nosearch|none/.test(citeCfg().by);
function draftCites() {
  const instr = $('#prompt').value, all = SOURCES.map(s => ({ s: s.id, r: Cites.extract($('#t-' + s.id)?.value || '', instr) }));
  const cases = new Set(), secs = all.reduce((a, x) => a + x.r.items.filter(i => i.type === 'statute').length, 0);
  all.forEach(x => x.r.items.forEach(i => i.type === 'case' && cases.add(i.cite.toLowerCase())));
  return { cases: cases.size, secs };
}
function renderCiteRow() {
  const c = citeCfg(); $('#citeOn').checked = c.on; $('#citeBy').value = c.by; $('#citeBy').disabled = !c.on;
  const el = $('#citeEst'); if (!c.on) return (el.textContent = 'Off: the judges check citations from their own knowledge only.');
  const { cases, secs } = draftCites();
  if (!cases && !secs) return (el.textContent = 'Section numbers are checked free on this computer; cases are sent to the verifier model.');
  const prov = citeProvider();
  if (prov === 'none' || !cases) return (el.textContent = `${secs} section citation(s) found; checked free on this computer.`);
  const search = citeSearch(), n = Math.min(cases, 60);
  const lo = costBreak(model(prov), { input: 1500 + n * 150 + (search ? n * 1500 : 0), output: 600 + n * 120, calls: 1, searches: search ? n : 0, searchPrice: server.searchPrice?.[prov] });
  const hi = costBreak(model(prov), { input: 3000 + n * 250 + (search ? n * 4000 : 0), output: 4000 + n * 250, calls: 1, searches: search ? n * 2 : 0, searchPrice: server.searchPrice?.[prov] });
  el.textContent = `${secs} section(s) checked free; ${n} case(s) sent to ${NAME(prov)}${search ? ' with web search' : ''}. Est. ${lo?.total != null ? inr(lo.total) + '–' + inr(hi.total) : '–'}${prov === 'gemini' && search ? ' (Google gives 5,000 free searches a month)' : ''}.`;
}
$('#citeOn').onchange = e => { cfg.cite = { ...citeCfg(), on: e.target.checked }; saveCfg(); renderCiteRow(); };
$('#citeBy').onchange = e => { cfg.cite = { ...citeCfg(), by: e.target.value }; saveCfg(); renderCiteRow(); };
const CITE_LABEL = { ok: ['ok', 'Section exists'], check: ['warn', 'Check'], invalid: ['bad', 'Does not exist / repealed'], verified: ['ok', 'Verified'], unverified: ['warn', 'Unverified'], likely_fabricated: ['bad', 'Likely fabricated'], unchecked: ['', 'Not checked'] };
const citeBadge = st => { const [c, t] = CITE_LABEL[st] || ['', st]; return `<span class="cbadge ${c}">${esc(t)}</span>`; };
function citeCounts(c) { const it = c?.items || [], n = st => it.filter(i => i.status === st).length; return c?.counts || { statutes: it.filter(i => i.type === 'statute').length, cases: it.filter(i => i.type === 'case').length, ok: n('ok'), check: n('check'), invalid: n('invalid'), verified: n('verified'), unverified: n('unverified'), fabricated: n('likely_fabricated'), unchecked: n('unchecked') }; }
function citeSection(r) {
  const cc = r.citeCheck; if (!cc?.bySource) return '';
  const order = r.results.map(x => x.source).filter(s => cc.bySource[s]);
  const how = cc.verifier ? `Cases checked by ${esc(NAME(cc.verifier.provider))} (${esc(cc.verifier.model)})${cc.searched ? ' with web search' : ' from its own knowledge, without web search'}.` : cc.error ? `Case check failed: ${esc(cc.error)}` : 'No cases were checked.';
  const era = cc.era === 'new' ? 'The events in the instruction are after 1 July 2024, so the BNS, BNSS and BSA apply.' : cc.era === 'old' ? 'The events in the instruction are before 1 July 2024, so the IPC applies to the offence.' : cc.era === 'mixed' ? 'The instruction has dates on both sides of 1 July 2024; check which code applies to each event.' : '';
  return `<div class="cites"><h3>Citation check</h3>
    <p class="sum">Section numbers are checked on this computer against each Act's numbering, known repeals and struck-down sections, and the old/new criminal codes. ${how} ${era} This is a screening aid, not proof: a section can exist and still be the wrong one, and a verifier model can be wrong, more so without web search. Check anything marked red before relying on it.</p>
    <div class="scroll"><table class="cite-sum"><thead><tr><th>Draft</th><th>Sections</th><th>Sections to check</th><th>Wrong sections</th><th>Cases</th><th>Verified</th><th>Unverified</th><th>Likely fabricated</th></tr></thead><tbody>
    ${order.map(s => { const k = citeCounts(cc.bySource[s]); return `<tr class="${s === 'jurinex' ? 'jx' : ''}"><td>${dot(s)} ${esc(NAME(s))}</td><td>${k.statutes}</td><td>${k.check || ''}</td><td class="${k.invalid ? 'lo' : ''}">${k.invalid || ''}</td><td>${k.cases}</td><td>${k.verified || ''}</td><td>${k.unverified || ''}${k.unchecked ? ` <span class="sum">(${k.unchecked} not checked)</span>` : ''}</td><td class="${k.fabricated ? 'lo' : ''}">${k.fabricated || ''}</td></tr>`; }).join('')}</tbody></table></div>
    ${order.map(s => { const it = cc.bySource[s].items; return `<details${s === 'jurinex' ? ' open' : ''}><summary>${esc(NAME(s))}: ${it.length} citation(s)</summary>${it.length ? `<div class="scroll"><table class="cite-tab"><thead><tr><th>Citation</th><th>Result</th><th>Note</th></tr></thead><tbody>${it.map(i => `<tr><td>${esc(i.cite)}${i.type === 'case' && i.correct && i.correct.toLowerCase() !== (i.reporter || '').toLowerCase() ? `<div class="sum">Correct citation: ${esc(i.correct)}</div>` : ''}</td><td>${citeBadge(i.status)}</td><td>${esc(i.note || '')}${i.supports === 'no' ? ' <b>Does not support the point it is cited for.</b>' : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="sum">No citations found.</p>'}</details>`; }).join('')}</div>`;
}

// ---------- Gap report (History) ----------
let histRuns = [];
const GROUP = { draft: r => r.draftType || r.docType || 'Not recorded', role: r => r.role || 'Not recorded', language: r => r.language || 'English' };
const normIssue = t => String(t || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\b(the|a|an|of|and|or|to|is|are|in|for|no|not|missing|lacks?|does|do)\b/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 7).join(' ');
function pickedRuns() { const ids = $$('#histBody [data-pick]:checked').map(b => +b.dataset.pick); return ids.length ? ids.map(i => histRuns[i]) : histRuns; }
function gapStats(runs, by = 'draft') {
  runs = runs.filter(r => r.results?.some(x => x.source === 'jurinex'));
  const crit = {}, groups = {}, issues = { missing: {}, weak: {}, cite: {} }, citeT = {};
  const label = r => `${r.at || ''} · ${r.draftType || r.docType || 'untitled run'}`;
  for (const r of runs) {
    const jx = r.results.find(x => x.source === 'jurinex'), others = r.results.filter(x => x.source !== 'jurinex');
    for (const c of r.rubric || []) {
      const b = others.slice().sort((a, z) => z.scores[c.id] - a.scores[c.id])[0]; if (!b) continue;
      const g = jx.scores[c.id] - b.scores[c.id], o = crit[c.id] || (crit[c.id] = { name: c.name, weight: c.weight, n: 0, jx: 0, best: 0, gap: 0, behind: 0, by: {} });
      o.n++; o.jx += jx.scores[c.id]; o.best += b.scores[c.id]; o.gap += g; if (g < 0) { o.behind++; o.by[b.source] = (o.by[b.source] || 0) + 1; }
    }
    const k = GROUP[by](r), G = groups[k] || (groups[k] = { n: 0, total: 0, rank: 0, first: 0, gapTot: 0, crit: {} });
    const bo = others.slice().sort((a, z) => z.total - a.total)[0];
    G.n++; G.total += jx.total; G.rank += jx.rank; if (jx.rank === 1) G.first++; G.gapTot += jx.total - (bo?.total ?? jx.total);
    for (const c of r.rubric || []) { const b = others.slice().sort((a, z) => z.scores[c.id] - a.scores[c.id])[0]; if (b) { const q = G.crit[c.id] || (G.crit[c.id] = { name: c.name, s: 0, n: 0 }); q.s += jx.scores[c.id] - b.scores[c.id]; q.n++; } }
    const add = (bag, list) => { const seen = new Set(); for (const t of list) { const key = normIssue(t); if (!key || seen.has(key)) continue; seen.add(key); const o = bag[key] || (bag[key] = { n: 0, text: t, ex: [] }); o.n++; if (o.ex.length < 3) o.ex.push(label(r)); } };
    add(issues.missing, jx.perJudge.flatMap(p => p.missing || [])); add(issues.weak, jx.perJudge.flatMap(p => p.weaknesses || [])); add(issues.cite, jx.perJudge.flatMap(p => p.citationIssues || []));
    if (r.citeCheck?.bySource) for (const [s, v] of Object.entries(r.citeCheck.bySource)) { const k2 = s === 'jurinex' ? 'jurinex' : 'others', t = citeT[k2] || (citeT[k2] = { drafts: 0, invalid: 0, fabricated: 0, check: 0, cites: 0 }), c = citeCounts(v); t.drafts++; t.invalid += c.invalid; t.fabricated += c.fabricated; t.check += c.check; t.cites += c.statutes + c.cases; }
  }
  const critList = Object.entries(crit).map(([id, o]) => ({ id, ...o, jx: o.jx / o.n, best: o.best / o.n, gap: o.gap / o.n, behindPct: o.behind / o.n * 100, topBy: Object.entries(o.by).sort((a, b) => b[1] - a[1])[0]?.[0] || '' })).sort((a, b) => a.gap - b.gap);
  const groupList = Object.entries(groups).map(([k, G]) => { const w = Object.values(G.crit).map(q => ({ name: q.name, g: q.s / q.n })).sort((a, b) => a.g - b.g)[0]; return { key: k, n: G.n, total: G.total / G.n, rank: G.rank / G.n, firstPct: G.first / G.n * 100, gap: G.gapTot / G.n, weakest: w && w.g < 0 ? w : null }; }).sort((a, b) => b.n - a.n);
  const top = bag => Object.values(bag).sort((a, b) => b.n - a.n).slice(0, 12);
  return { n: runs.length, by, critList, groupList, missing: top(issues.missing), weak: top(issues.weak), cite: top(issues.cite), citeT };
}
const BY_NAME = { draft: 'Draft type', role: 'Role', language: 'Language' };
function gapHtml(g, forPrint) {
  if (!g.n) return '<div class="empty">No runs with a Jurinex draft yet.</div>';
  const f1 = v => v.toFixed(1), sg = v => (v > 0 ? '+' : '') + v.toFixed(1);
  const issueList = (t, a) => `<div><div class="k">${t}</div>${a.length ? `<ol class="issues">${a.map(o => `<li><b>${o.n}×</b> ${esc(o.text)}<div class="sum">e.g. ${o.ex.map(esc).join('; ')}</div></li>`).join('')}</ol>` : '<p class="sum">None flagged.</p>'}</div>`;
  const ct = g.citeT;
  return `<p class="lede">${g.n} run(s). A negative gap means Jurinex scored below the best other model on that criterion (scores out of 10).</p>
  <div class="scroll"><table class="gap-tab"><thead><tr><th>Criterion</th><th>Weight</th><th>Jurinex avg</th><th>Best other avg</th><th>Avg gap</th><th>Runs behind</th><th>Most often beaten by</th></tr></thead><tbody>
  ${g.critList.map(c => `<tr><td>${esc(c.name)}</td><td>${c.weight}%</td><td>${f1(c.jx)}</td><td>${f1(c.best)}</td><td class="${c.gap < -0.05 ? 'lo' : c.gap > 0.05 ? 'hi' : ''}">${sg(c.gap)}</td><td>${Math.round(c.behindPct)}%</td><td>${c.topBy ? esc(NAME(c.topBy)) : '–'}</td></tr>`).join('')}</tbody></table></div>
  <h3 class="gh">By ${esc(BY_NAME[g.by].toLowerCase())}</h3>
  <div class="scroll"><table class="gap-tab"><thead><tr><th>${esc(BY_NAME[g.by])}</th><th>Runs</th><th>Jurinex avg /100</th><th>Avg rank</th><th>Ranked first</th><th>Gap to best other</th><th>Weakest criterion</th></tr></thead><tbody>
  ${g.groupList.map(x => `<tr><td>${esc(x.key)}</td><td>${x.n}</td><td>${f1(x.total)}</td><td>${f1(x.rank)}</td><td>${Math.round(x.firstPct)}%</td><td class="${x.gap < -0.05 ? 'lo' : x.gap > 0.05 ? 'hi' : ''}">${sg(x.gap)}</td><td>${x.weakest ? `${esc(x.weakest.name)} (${sg(x.weakest.g)})` : '–'}</td></tr>`).join('')}</tbody></table></div>
  ${ct.jurinex ? `<p class="sum" style="margin-top:10px">Citation check: Jurinex had ${ct.jurinex.invalid} wrong section(s) and ${ct.jurinex.fabricated} likely fabricated case(s) in ${ct.jurinex.drafts} checked draft(s)${ct.others ? `; the other models had ${ct.others.invalid} and ${ct.others.fabricated} in ${ct.others.drafts}` : ''}.</p>` : ''}
  <div class="gap-issues${forPrint ? ' print' : ''}">${issueList('Clauses Jurinex missed most often', g.missing)}${issueList('Most frequent weaknesses', g.weak)}${issueList('Citation issues raised by judges', g.cite)}</div>
  <p class="sum">Counts are runs in which a judge raised the point. Similar wording is grouped by its first words, so related points phrased differently may be counted separately.</p>`;
}
function renderGap() {
  const el = $('#gapBody'); if (!el) return;
  const picked = $$('#histBody [data-pick]:checked').length;
  const g = gapStats(pickedRuns(), $('#gapBy').value || 'draft');
  el.innerHTML = (picked ? `<p class="status">Showing the ${picked} ticked run(s). Untick all to see every run.</p>` : '') + gapHtml(g);
}
$('#gapBy').onchange = renderGap;
$('#gapCsv').onclick = () => {
  const g = gapStats(pickedRuns(), $('#gapBy').value), q = v => `"${String(v ?? '').replace(/"/g, '""')}"`, L = [];
  L.push('Jurinex gap report,' + q(new Date().toLocaleString('en-IN')) + ',' + q(g.n + ' runs'), '');
  L.push(['criterion', 'weight', 'jurinex_avg', 'best_other_avg', 'avg_gap', 'pct_runs_behind', 'most_often_beaten_by'].join(','));
  g.critList.forEach(c => L.push([q(c.name), c.weight, c.jx.toFixed(2), c.best.toFixed(2), c.gap.toFixed(2), c.behindPct.toFixed(0), q(NAME(c.topBy))].join(',')));
  L.push('', [q(BY_NAME[g.by]), 'runs', 'jurinex_avg_100', 'avg_rank', 'pct_first', 'gap_to_best_other', 'weakest_criterion', 'weakest_gap'].join(','));
  g.groupList.forEach(x => L.push([q(x.key), x.n, x.total.toFixed(2), x.rank.toFixed(2), x.firstPct.toFixed(0), x.gap.toFixed(2), q(x.weakest?.name || ''), x.weakest ? x.weakest.g.toFixed(2) : ''].join(',')));
  for (const [t, a] of [['missed_clause', g.missing], ['weakness', g.weak], ['citation_issue', g.cite]]) { L.push('', [t, 'runs', 'examples'].join(',')); a.forEach(o => L.push([q(o.text), o.n, q(o.ex.join('; '))].join(','))); }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + L.join('\r\n')], { type: 'text/csv' })); a.download = `jurinex-gap-report-${new Date().toISOString().slice(0, 10)}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$('#gapPdf').onclick = () => { const r = pickedRuns(); if (!r.length) return toast('No runs yet.'); openReport(r); };

// ---------- Branded PDF report ----------
function reportRun(r, i, many) {
  const rb = r.rubric, jx = r.results.find(x => x.source === 'jurinex'), others = r.results.filter(x => x.source !== 'jurinex');
  const gaps = jx ? rb.map(c => { const b = others.slice().sort((a, z) => z.scores[c.id] - a.scores[c.id])[0]; return { c, d: jx.scores[c.id] - (b?.scores[c.id] ?? 0), by: b }; }).filter(g => g.d < 0).sort((a, b) => a.d - b.d) : [];
  const jn = jx?.perJudge || [], li = a => a.slice(0, 8).map(x => `<li>${esc(x)}</li>`).join('');
  const best = {}; rb.forEach(c => (best[c.id] = Math.max(...r.results.map(x => x.scores[c.id]))));
  const c = r.costs, cc = r.citeCheck;
  const costRows = c ? [c.suggestBr && ['Suggesting drafts', c.suggestBr.total ?? c.suggest], (c.instructionBr || c.instruction != null) && ['Writing the instruction', c.instructionBr?.total ?? c.instruction], ...Object.entries(c.drafts || {}).map(([k, v]) => [`${NAME(k)} draft`, c.draftsBr?.[k]?.total ?? v]), c.citesBr && ['Checking citations', c.citesBr.total], ...(c.judges || []).map(j => [`Judging by ${NAME(j.judge)}`, j.inr])].filter(Boolean) : [];
  const headline = !jx ? 'Results' : jx.rank === 1 ? `Jurinex ranks first of ${r.results.length}` : `Jurinex ranks ${ordinal(jx.rank)} of ${r.results.length}`;
  return `<section class="run${many ? ' brk' : ''}">
    ${many ? `<div class="runno">Run ${i + 1} of ${many}</div>` : ''}
    <h2>${esc(r.draftType || r.docType || 'Drafting comparison')}</h2>
    <table class="meta"><tr><td>Date</td><td>${esc(r.at || '')}</td><td>Acting for</td><td>${esc(r.role || '–')}</td></tr>
      <tr><td>Language</td><td>${esc(r.language || 'English')}</td><td>Jurisdiction</td><td>${esc(r.jurisdiction || '–')}</td></tr>
      <tr><td>Case files</td><td colspan="3">${esc((r.sourceDocs || []).map(f => f.name).join(', ') || r.sourceDoc || '–')}</td></tr>
      <tr><td>Judges</td><td colspan="3">${(r.judges || []).filter(j => !j.error).map(j => esc(NAME(j.judge) + ' (' + j.model + ')')).join(', ')}, blind</td></tr></table>
    <h3>${esc(headline)}</h3>
    <div class="board">${r.results.map(x => `<div class="rk${x.source === 'jurinex' ? ' jx' : ''}"><span class="n">${x.rank}</span><span class="who">${esc(NAME(x.source))}<small>${esc(x.model || '')}</small></span><span class="bar"><i style="width:${x.total.toFixed(1)}%"></i></span><span class="tot">${x.total.toFixed(1)}</span></div>`).join('')}</div>
    <h3>Scores by criterion (out of 10)</h3>
    <table class="mx"><thead><tr><th>Criterion</th><th>Weight</th>${r.results.map(x => `<th class="${x.source === 'jurinex' ? 'jx' : ''}">${esc(NAME(x.source))}</th>`).join('')}</tr></thead><tbody>
    ${rb.map(cr => `<tr><td>${esc(cr.name)}</td><td>${cr.weight}%</td>${r.results.map(x => `<td class="${x.scores[cr.id] === best[cr.id] ? 'b' : ''}${x.source === 'jurinex' ? ' jx' : ''}">${x.scores[cr.id].toFixed(1)}</td>`).join('')}</tr>`).join('')}
    <tr class="tot"><td>Total /100</td><td></td>${r.results.map(x => `<td class="${x.source === 'jurinex' ? 'jx' : ''}">${x.total.toFixed(1)}</td>`).join('')}</tr></tbody></table>
    ${jx ? `<h3>Key gaps for Jurinex</h3><div class="two"><div><div class="k">Criteria behind the best model</div><ul>${gaps.map(g => `<li><b>${esc(g.c.name)}</b>: ${Math.abs(g.d).toFixed(1)} below ${esc(NAME(g.by.source))}</li>`).join('') || '<li>Matches or beats every model on every criterion.</li>'}</ul></div>
      <div><div class="k">Missing clauses flagged</div><ul>${li(uniq(jn.flatMap(n => n.missing))) || '<li>None</li>'}</ul><div class="k">Weaknesses</div><ul>${li(uniq(jn.flatMap(n => n.weaknesses))) || '<li>None</li>'}</ul></div></div>` : ''}
    ${cc?.bySource ? `<h3>Citation check</h3><table class="mx"><thead><tr><th>Draft</th><th>Sections</th><th>To check</th><th>Wrong</th><th>Cases</th><th>Verified</th><th>Unverified</th><th>Likely fabricated</th></tr></thead><tbody>${r.results.filter(x => cc.bySource[x.source]).map(x => { const k = citeCounts(cc.bySource[x.source]); return `<tr><td class="${x.source === 'jurinex' ? 'jx' : ''}">${esc(NAME(x.source))}</td><td>${k.statutes}</td><td>${k.check}</td><td class="${k.invalid ? 'bad' : ''}">${k.invalid}</td><td>${k.cases}</td><td>${k.verified}</td><td>${k.unverified + k.unchecked}</td><td class="${k.fabricated ? 'bad' : ''}">${k.fabricated}</td></tr>`; }).join('')}</tbody></table>
      ${(() => { const bad = (cc.bySource.jurinex?.items || []).filter(i => ['invalid', 'likely_fabricated', 'check'].includes(i.status)); return bad.length ? `<div class="k">Jurinex citations to review</div><ul>${bad.slice(0, 10).map(i => `<li><b>${esc(i.cite)}</b>: ${esc((CITE_LABEL[i.status] || [])[1] || i.status)}${i.note ? '. ' + esc(i.note) : ''}</li>`).join('')}</ul>` : ''; })()}
      <p class="fine">Sections checked against each Act's numbering, repeals and the IPC/BNS, CrPC/BNSS and Evidence Act/BSA change. Cases checked by ${cc.verifier ? esc(NAME(cc.verifier.provider)) + (cc.searched ? ' with web search' : ' without web search') : 'no verifier'}. A screening aid, not proof.</p>` : ''}
    ${c ? `<h3>Cost of this run</h3><table class="mx cost"><tbody>${costRows.map(([l, v]) => `<tr><td>${esc(l)}</td><td>${inr(v)}</td></tr>`).join('')}<tr class="tot"><td>Total</td><td>${inr(c.total)}</td></tr></tbody></table>${c.totalBr ? `<p class="fine">Input ${inr(c.totalBr.inInr)} · Output ${inr(c.totalBr.outInr)} · Thinking ${inr(c.totalBr.thinkInr)}${c.totalBr.searchInr ? ` · Web searches ${inr(c.totalBr.searchInr)}` : ''} · at ₹${c.usdInr} per US$${c.jurinexPerDraft ? ` · Jurinex ${inr(c.jurinexPerDraft)} per draft (not in total)` : ''}</p>` : ''}` : ''}
    ${(r.judges || []).some(j => j.summary) ? `<h3>What the judges said</h3>${r.judges.filter(j => j.summary).map(j => `<p><b>${esc(NAME(j.judge))}:</b> ${esc(j.summary)}</p>`).join('')}<p class="fine">Labels used: ${Object.entries(r.labels || {}).map(([l, s]) => esc(l + ' = ' + NAME(s))).join(', ')}</p>` : ''}
  </section>`;
}
function openReport(runs) {
  const win = window.open('', '_blank'); if (!win) return toast('Allow pop-ups for this page to open the report.');
  const many = runs.length > 1, base = location.origin + '/';
  const jxs = runs.map(r => r.results.find(x => x.source === 'jurinex')).filter(Boolean);
  const g = many ? gapStats(runs, $('#gapBy')?.value || 'draft') : null;
  const title = many ? `Jurinex benchmark report · ${runs.length} runs` : `Jurinex benchmark report · ${runs[0].draftType || runs[0].docType || 'drafting comparison'}`;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
@page{size:A4;margin:16mm 14mm 18mm}
*{box-sizing:border-box}body{font:10.5pt/1.45 "Segoe UI",Inter,Arial,"Nirmala UI",sans-serif;color:#2f3136;margin:0}
.top{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid #bc1b2a;padding-bottom:8px;margin-bottom:14px}
.top img{height:34px}.top .by{display:flex;align-items:center;gap:6px;font-size:9pt;color:#54575c}.top .by img{height:22px}
h1{font:600 18pt Poppins,"Segoe UI",sans-serif;margin:0 0 2px}h2{font:600 14pt Poppins,"Segoe UI",sans-serif;margin:0 0 6px}h3{font:600 11pt Poppins,"Segoe UI",sans-serif;margin:14px 0 6px;color:#a3151f}
.sub{color:#54575c;margin:0 0 12px}.k{font-weight:600;font-size:9pt;text-transform:uppercase;letter-spacing:.04em;color:#54575c;margin:6px 0 2px}
table{border-collapse:collapse;width:100%;font-size:9.5pt}td,th{border:1px solid #d9dadc;padding:4px 6px;text-align:left;vertical-align:top}th{background:#f3f3f4}
table.meta td:nth-child(odd){width:16%;color:#54575c;background:#fafafa}
.mx td:not(:first-child),.mx th:not(:first-child){text-align:center}.mx td.b{font-weight:700}.mx .jx{background:#fbeced}.mx tr.tot td{font-weight:700;border-top:2px solid #2f3136}.mx td.bad{color:#a3151f;font-weight:700}
.mx.cost{width:60%}.mx.cost td:last-child{text-align:right}
.board{display:grid;gap:4px}.rk{display:grid;grid-template-columns:22px 190px 1fr 46px;gap:8px;align-items:center;padding:4px 6px;border:1px solid #e4e4e6;border-radius:6px}
.rk.jx{border-color:#bc1b2a;background:#fbeced}.rk .n{font-weight:700}.rk small{display:block;color:#7a7c80;font-size:8pt}.rk .bar{height:8px;background:#eee;border-radius:4px;overflow:hidden}.rk .bar i{display:block;height:100%;background:#54575c}.rk.jx .bar i{background:#bc1b2a}.rk .tot{font-weight:700;text-align:right}
.two{display:grid;grid-template-columns:1fr 1fr;gap:14px}ul,ol{margin:2px 0 6px;padding-left:18px}li{margin:1px 0}
.fine,.sum{font-size:8.5pt;color:#6b6d72}.lo{color:#a3151f;font-weight:700}.hi{color:#1d6b3a}
.gh{margin-top:14px}.gap-issues{display:grid;grid-template-columns:1fr;gap:6px;margin-top:8px}.issues li{margin-bottom:3px}
.brk{break-before:page}.runno{font-size:9pt;color:#bc1b2a;font-weight:600}
tr,.rk,li,.meta{break-inside:avoid}h2,h3,.k{break-after:avoid}
footer{margin-top:18px;border-top:1px solid #d9dadc;padding-top:6px;font-size:8pt;color:#7a7c80;display:flex;justify-content:space-between;gap:12px}
.bar-note{display:none}@media screen{body{max-width:900px;margin:20px auto;padding:0 16px}.bar-note{display:block;background:#fff6d6;border:1px solid #e8d27a;padding:8px 12px;border-radius:6px;margin-bottom:12px;font-size:10pt}}
@media print{.bar-note{display:none}}
</style></head><body>
<div class="bar-note">To save as PDF: in the print window choose <b>Save as PDF</b> (or Microsoft Print to PDF). Turn off "Headers and footers" for a clean page.</div>
<div class="top"><img src="${base}brand/jurinex-logo.png" alt="Jurinex"><span class="by">by <img src="${base}brand/tuebiluf-logo.png" alt="Tuebiluf AI"></span></div>
<h1>${esc(title)}</h1>
<p class="sub">Jurinex drafting test lab · Tuebiluf Ai Pvt Ltd · prepared ${esc(new Date().toLocaleString('en-IN'))}</p>
${many ? `<h2>Summary</h2><table class="meta"><tr><td>Runs</td><td>${runs.length}</td><td>Jurinex average</td><td>${(jxs.reduce((a, x) => a + x.total, 0) / (jxs.length || 1)).toFixed(1)} / 100</td></tr><tr><td>Ranked first</td><td>${jxs.filter(x => x.rank === 1).length} of ${jxs.length}</td><td>Total cost</td><td>${inr(sumCost(runs.map(r => r.costs?.total)))}</td></tr></table>
<h3>Where Jurinex falls behind</h3>${gapHtml(g, true)}` : ''}
${runs.map((r, i) => reportRun(r, i, many ? runs.length : 0)).join('')}
<footer><span>Jurinex · Tuebiluf Ai Pvt Ltd · Confidential</span><span>Scores are from AI judges, averaged; check legal points before relying on them.</span></footer>
<script>window.onload=()=>setTimeout(()=>window.print(),400)<\/script>
</body></html>`;
  win.document.open(); win.document.write(html); win.document.close();
}

function showLab() { $('#lab').hidden = false; $('#hist').hidden = true; $('#tabLab').classList.add('on'); $('#tabHist').classList.remove('on'); }

// ---------- Settings ----------
function renderPriceFields(useDefaults) {
  const ids = [...new Set([...PROVIDERS.flatMap(p => catalog(p.id)), ...Object.keys(server.prices || {}), ...Object.keys(cfg.prices || {})])];
  const get = m => (useDefaults ? server.prices?.[m] : priceOf(m)) || {};
  $('#usdInr').value = useDefaults ? server.usdInr : usdInr();
  $('#jxInr').value = cfg.jurinexInr ?? '';
  $('#priceRows').innerHTML = ids.map(m => { const p = get(m); return `<tr><td><code>${esc(m)}</code>${p.over ? `<div class="sum">over ${fmt(p.over.tokens)} input tokens: $${p.over.in} / $${p.over.out}</div>` : ''}</td><td><input type="number" step="0.01" min="0" data-pin="${esc(m)}" value="${p.in ?? ''}" aria-label="${esc(m)} input price"></td><td><input type="number" step="0.01" min="0" data-pout="${esc(m)}" value="${p.out ?? ''}" aria-label="${esc(m)} output price"></td></tr>`; }).join('');
  $('#priceNote').textContent = `Default prices are list prices checked ${server.pricesChecked || ''}. Thinking/reasoning tokens are billed as output.`;
}
function openSettings() {
  $('#provFields').innerHTML = PROVIDERS.map(p => `
    <div class="prov">
      <div><label for="k-${p.id}">${p.name} API key ${server.envKeys[p.id] ? '<span style="color:var(--ok)">· set in .env</span>' : ''}</label><input id="k-${p.id}" type="password" autocomplete="off" value="${esc(cfg.keys[p.id] || '')}" placeholder="${server.envKeys[p.id] ? 'Using key from .env' : 'Paste key'}"></div>
      <div><label for="l-${p.id}">${p.name} models in the dropdown</label><textarea id="l-${p.id}" rows="3" style="font-size:13px">${esc(catalog(p.id).join('\n'))}</textarea>
        <div class="row" style="margin-top:6px"><button type="button" class="sm" data-live="${p.id}">Load live list</button><span class="status" id="ls-${p.id}"></span></div></div>
    </div>`).join('');
  $$('[data-live]').forEach(b => b.onclick = async () => {
    const p = b.dataset.live, st = $('#ls-' + p); st.className = 'status'; st.textContent = 'Loading…';
    const keys = { ...cfg.keys, [p]: $('#k-' + p).value.trim() };
    try { const r = await api('/api/models', { provider: p, cfg: { ...cfg, keys } }); $('#l-' + p).value = r.models.map(m => m.id).join('\n'); st.className = 'status ok'; st.textContent = `${r.models.length} models`; }
    catch (e) { st.className = 'status err'; st.textContent = e.message; }
  });
  const rub = rubric();
  $('#rubricFields').innerHTML = rub.map(c => `<div class="rub"><label for="w-${c.id}" style="margin:0;color:var(--ink)" title="${esc(c.guide)}">${esc(c.name)}<br><span class="sum">${esc(c.guide.slice(0, 110))}${c.guide.length > 110 ? '…' : ''}</span></label><input id="w-${c.id}" type="number" min="0" max="100" value="${c.weight}"></div>`).join('') + '<button type="button" class="sm" id="rstRub">Reset to default weights</button>';
  const sum = () => ($('#rubSum').textContent = `Total weight: ${rub.reduce((a, c) => a + (Number($('#w-' + c.id).value) || 0), 0)} (scores are normalised, so the total need not be exactly 100).`);
  $$('#rubricFields input').forEach(i => i.oninput = sum); sum();
  $('#rstRub').onclick = () => { server.rubric.forEach(c => ($('#w-' + c.id).value = c.weight)); sum(); };
  $('#sysPrompt').value = cfg.system || '';
  renderPriceFields();
  if (!$('#set').open) $('#set').showModal();
}
$('#setForm').addEventListener('submit', e => {
  if (e.submitter?.value !== 'save') return;
  PROVIDERS.forEach(p => {
    cfg.keys[p.id] = $('#k-' + p.id).value.trim();
    const l = [...new Set($('#l-' + p.id).value.split(/[\n,]/).map(x => x.trim()).filter(Boolean))];
    cfg.catalog[p.id] = l;
    if (l.length && !l.includes(model(p.id))) cfg.models[p.id] = l[0];
  });
  cfg.rubric = rubric().map(c => ({ ...c, weight: Number($('#w-' + c.id).value) || 0 }));
  cfg.system = $('#sysPrompt').value.trim();
  cfg.usdInr = Number($('#usdInr').value) || server.usdInr;
  cfg.jurinexInr = $('#jxInr').value === '' ? null : Number($('#jxInr').value);
  cfg.prices = {};
  $$('[data-pin]').forEach(el => {
    const m = el.dataset.pin, i = el.value, o = $(`[data-pout="${CSS.escape(m)}"]`).value;
    if (i === '' && o === '') return;
    const def = server.prices?.[m]; const p = { in: Number(i) || 0, out: Number(o) || 0 };
    if (def?.over && def.in === p.in && def.out === p.out) p.over = def.over;
    if (!def || def.in !== p.in || def.out !== p.out) cfg.prices[m] = p;
  });
  saveCfg(); renderEstimate(); renderCostBar(); renderCols(); renderGenSelect(); renderJudges(); keyCheck(); toast('Settings saved');
});

// ---------- court-ready download ----------
let dlSource = null;
const COURT_DEFAULT = { fontSize: 14, lineSpacing: 1.5, marginLeftIn: 1.75, marginOtherIn: 1, pageNumbers: true, signature: true, advocate: '', enrolment: '', advocateFor: '', place: '', firm: '' };
function openDownload(id) {
  const text = $('#t-' + id).value.trim();
  if (!text) return toast('This draft is empty.');
  dlSource = id; const c = { ...COURT_DEFAULT, ...(cfg.court || {}) };
  $('#dlTitle').textContent = `Download ${NAME(id)} draft`;
  $('#dlFont').value = String(c.fontSize); $('#dlSpace').value = String(c.lineSpacing); $('#dlLeft').value = String(c.marginLeftIn); $('#dlOther').value = String(c.marginOtherIn);
  $('#dlPages').checked = c.pageNumbers; $('#dlSig').checked = c.signature;
  $('#dlAdv').value = c.advocate; $('#dlEnr').value = c.enrolment; $('#dlFor').value = c.advocateFor; $('#dlPlace').value = c.place; $('#dlFirm').value = c.firm;
  $('#dlSigFields').hidden = !c.signature; $('#dlStatus').textContent = '';
  $('#dl').showModal();
}
function courtOpts() {
  cfg.court = { fontSize: Number($('#dlFont').value), lineSpacing: Number($('#dlSpace').value), marginLeftIn: Number($('#dlLeft').value), marginOtherIn: Number($('#dlOther').value),
    pageNumbers: $('#dlPages').checked, signature: $('#dlSig').checked, advocate: $('#dlAdv').value.trim(), enrolment: $('#dlEnr').value.trim(), advocateFor: $('#dlFor').value.trim(), place: $('#dlPlace').value.trim(), firm: $('#dlFirm').value.trim() };
  saveCfg(); return cfg.court;
}
function dlName() {
  const kind = (lastGen.docType || (dtypeValue() !== 'auto' ? dtypeValue() : '') || 'draft');
  return `${kind} - ${NAME(dlSource)} - ${new Date().toLocaleDateString('en-CA')}`;
}
async function exportDraft(format) {
  const options = { ...courtOpts(), lang: lang().code, rtl: !!lang().rtl && !bilingual() }, text = $('#t-' + dlSource).value, title = dlName();
  const st = $('#dlStatus'); st.className = 'status'; st.textContent = 'Formatting…';
  const win = format === 'html' ? window.open('', '_blank') : null;   // open first, or the browser blocks the pop-up
  try {
    const r = await fetch('/api/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, title, filename: title, format, options }) });
    if (!r.ok) { let m = r.statusText; try { m = (await r.json()).error; } catch {} throw new Error(m); }
    if (format === 'html') {
      const html = await r.text();
      if (!win) throw new Error('The browser blocked the print window. Allow pop-ups for localhost and try again.');
      win.document.open(); win.document.write(html); win.document.close();
      st.textContent = 'Print view opened in a new tab. Choose "Save as PDF" there.';
    } else {
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a'); a.href = url; a.download = title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-') + '.docx';
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
      st.className = 'status ok'; st.textContent = 'Downloaded. Check your Downloads folder.';
    }
  } catch (e) { if (win) win.close(); st.className = 'status err'; st.textContent = e.message; }
}
$('#rstPrice').onclick = () => { cfg.prices = {}; renderPriceFields(true); };
$('#dlDocx').onclick = () => exportDraft('docx');
$('#dlPdf').onclick = () => exportDraft('html');
$('#dlSig').onchange = e => ($('#dlSigFields').hidden = !e.target.checked);

// ---------- reader, steps ----------
function openReader(title, text) { $('#readTitle').textContent = title; $('#readBody').textContent = text || '(empty)'; $('#readBody').dir = 'auto'; $('#readCopy').onclick = () => copy(text); $('#reader').showModal(); }
$('#readClose').onclick = () => $('#reader').close();
function steps() {
  const done = { 1: docs.length > 0, 2: !!$('#prompt').value.trim(), 3: !!$('#t-jurinex')?.value.trim() && PROVIDERS.some(p => $('#t-' + p.id)?.value.trim()), 4: !!lastResult };
  $$('.rail a').forEach(a => a.classList.toggle('done', done[a.dataset.step]));
  const first = [2, 3, 4].find(n => !done[n]); $$('.rail a').forEach(a => a.classList.toggle('active', Number(a.dataset.step) === first));
  $('#r2').textContent = done[2] ? `${fmt(words($('#prompt').value))} words` : 'Write or auto-generate';
  const n = SOURCES.filter(s => $('#t-' + s.id)?.value.trim()).length; $('#r3').textContent = n ? `${n} of 4 drafts ready` : 'Jurinex + 3 models';
  $('#r4').textContent = lastResult ? `Jurinex ${lastResult.results.find(x => x.source === 'jurinex')?.total.toFixed(1) ?? '–'} / 100` : 'Blind judging';
}
function keyCheck() {
  const missing = PROVIDERS.filter(p => !server.envKeys?.[p.id] && !cfg.keys[p.id]);
  if (missing.length) $('#promptStatus').innerHTML = `<span style="color:var(--red-ink)">Add API keys for ${missing.map(p => p.name).join(', ')} in Settings (or .env).</span>`;
}

// ---------- wiring ----------
const drop = $('#drop');
drop.onclick = () => $('#fileIn').click();
drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileIn').click(); } };
$('#fileIn').onchange = e => onFiles(e.target.files);
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => onFiles(e.dataTransfer.files));
$('#genPrompt').onclick = generatePrompt;
$('#genModel').onchange = () => { cfg.generator = $('#genModel').value; saveCfg(); renderDoc(); };
$('#attachDoc').onchange = e => { cfg.attachDoc = e.target.checked; saveCfg(); renderEstimate(); renderDoc(); };
$('#copyJx').onclick = () => { const t = fullInstruction(); if (!t) return toast('Nothing to copy yet.'); copy(t, 'Instruction copied. Paste it into Jurinex.'); };
$('#genBtn').onclick = generate; $('#judgeBtn').onclick = judge; $('#openSet').onclick = openSettings;
$('#tabHist').onclick = showHistory; $('#tabLab').onclick = showLab;
['#prompt', '#jur', '#guide', '#dtypeOther'].forEach(s => $(s).addEventListener('input', saveDraft));
$('#dtype').onchange = e => {
  const v = e.target.value;
  if (v === 'auto') { dtypeMode = 'auto'; sel = null; store.set('jx.sel', null); }
  else if (v === '__other') { dtypeMode = 'other'; sel = null; store.set('jx.sel', null); setTimeout(() => $('#dtypeOther').focus(), 0); }
  else { const x = sugList()[Number(v.slice(2))]; if (x) return pickSuggestion(x, false); }
  saveDraft(); renderRole(); renderEstimate();
};
$('#role').onchange = e => { cfg.role = e.target.value; saveCfg(); sugCat = 'All'; if (sel && !sugList().some(x => x.title === sel.title) && dtypeMode === 'pick') { sel = null; store.set('jx.sel', null); dtypeMode = 'auto'; } saveDraft(); renderRole(); renderEstimate(); autoSuggest(); };
$('#sugBtn').onclick = () => suggestDrafts(false);
function judgesReadSources() { return hasDocs() && (cfg.judgeSources ?? (indicDocs().length > 0)); }
function renderSrc() {
  const L = sourceLangs(), row = $('#srcRow'); if (!row) return;
  row.hidden = !hasDocs();
  $('#srcMode').value = cfg.srcMode || 'verbatim'; $('#srcMode').disabled = !L.length;
  $('#judgeSrc').checked = judgesReadSources();
  $('#srcInfo').innerHTML = L.length ? `Case files in <b>${esc(L.join(', '))}</b>. The rule below is added for every model, Jurinex and the judges.<details><summary>Show the rule</summary><pre>${esc(sourceNote())}</pre></details>` : 'All case files are in English, so no source-language rule is added.';
}
$('#srcMode').onchange = e => { cfg.srcMode = e.target.value; saveCfg(); renderSrc(); renderEstimate(); };
$('#judgeSrc').onchange = e => { cfg.judgeSources = e.target.checked; saveCfg(); renderEstimate(); };
$('#outLang').onchange = e => { cfg.lang = e.target.value; saveCfg(); renderLang(); renderEstimate(); };
$('#langMode').onchange = e => { cfg.langMode = e.target.value; saveCfg(); renderLang(); renderEstimate(); };

(async () => {
  try { server = await api('/api/config'); } catch { $('#promptStatus').innerHTML = '<span style="color:var(--red-ink)">Cannot reach the local server. Start it with: node server.js</span>'; }
  // Upgrade older saved settings.
  const ids = r => (r || []).map(c => c.id).sort().join();
  if (cfg.rubric && server.rubric?.length && ids(cfg.rubric) !== ids(server.rubric)) cfg.rubric = null;
  for (const k in cfg.models) if (server.retired?.[cfg.models[k]]) cfg.models[k] = '';
  for (const k in cfg.catalog) cfg.catalog[k] = (cfg.catalog[k] || []).filter(m => !server.retired?.[m]);
  if (!Array.isArray(cfg.judges)) cfg.judges = ['claude', 'gpt', 'gemini'];
  saveCfg();
  const d = store.get('jx.draft', {});
  $('#prompt').value = d.prompt || ''; $('#jur').value = d.jur || ''; $('#guide').value = d.guide || '';
  if (d.dtype) setDtype(d.dtype);
  $('#attachDoc').checked = !!cfg.attachDoc;
  renderCols(); renderLang(); renderGenSelect(); renderJudges();
  try { docs = (await idb.get('docs')) || []; } catch { docs = []; }
  if (docs.some(d => d.text && !d.textStatus)) { docs = docs.map(d => (d.textStatus ? d : faithful(d))); saveDocs(); }
  const old = store.get('jx.doc', null);   // v3.4 and earlier kept one file in localStorage
  if (old?.text && !docs.length) { docs = [{ id: 'f' + Date.now().toString(36), label: guessType(old.name), ...old }]; saveDocs(); }
  try { localStorage.removeItem('jx.doc'); } catch {}
  renderDoc(); renderRole(); promptMeta(); keyCheck(); renderEstimate(); renderCostBar();
  if (costs.instruction?.br) $('#instrCost').textContent = 'Instruction cost: ' + breakText(costs.instruction.br);
})();
}
