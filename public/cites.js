// Citation checker: pulls statute sections and case citations out of a draft, checks sections against each Act's
// numbering and known repeals, flags old/new criminal-code mix-ups, and builds the prompt for a model to verify cases.
// Checks on sections are mechanical (range and known notes), not a full statute database.
(function (root) {
'use strict';

const CUTOVER = new Date('2024-07-01T00:00:00Z');   // BNS, BNSS and BSA in force

// key, display name, aliases (regex source), highest section, notes on specific sections
const ACTS = [
  { key: 'IPC', name: 'Indian Penal Code, 1860', re: 'IPC|I\\.P\\.C\\.?|Indian Penal Code(?:,? 1860)?|Penal Code|भारतीय दंड संहिता|भा\\.?\\s?द\\.?\\s?सं\\.?|भादंवि|भा\\.द\\.वि\\.?', max: 511, old: true, kind: 'substantive',
    notes: { '497': 'struck down in Joseph Shine v. Union of India (2018)', '124A': 'kept in abeyance by the Supreme Court (S.G. Vombatkere, 2022); no BNS equivalent by that name', '377': 'read down in Navtej Singh Johar (2018) for consensual adults', '309': 'see Mental Healthcare Act 2017, s.115' } },
  { key: 'BNS', name: 'Bharatiya Nyaya Sanhita, 2023', re: 'BNS(?!S)|B\\.N\\.S\\.?(?!S)|Bharatiya Nyaya Sanhita(?:,? 2023)?|भारतीय न्याय संहिता', max: 358, kind: 'substantive' },
  { key: 'CrPC', name: 'Code of Criminal Procedure, 1973', re: 'Cr\\.?\\s?P\\.?\\s?C\\.?|Code of Criminal Procedure(?:,? 1973)?|दंड प्रक्रिया संहिता|द\\.?\\s?प्र\\.?\\s?सं\\.?|फौजदारी प्रक्रिया संहिता', max: 484, old: true, kind: 'procedure' },
  { key: 'BNSS', name: 'Bharatiya Nagarik Suraksha Sanhita, 2023', re: 'BNSS|B\\.N\\.S\\.S\\.?|Bharatiya Nagarik Suraksha Sanhita(?:,? 2023)?|भारतीय नागरिक सुरक्षा संहिता', max: 531, kind: 'procedure' },
  { key: 'IEA', name: 'Indian Evidence Act, 1872', re: 'Indian Evidence Act(?:,? 1872)?|Evidence Act(?:,? 1872)?|I\\.?E\\.?A\\.?|भारतीय साक्ष्य अधिनियम(?:,? 1872)?', max: 167, old: true, kind: 'evidence' },
  { key: 'BSA', name: 'Bharatiya Sakshya Adhiniyam, 2023', re: 'BSA|B\\.S\\.A\\.?|Bharatiya Sakshya Adhiniyam(?:,? 2023)?|भारतीय साक्ष्य अधिनियम,? 2023', max: 170, kind: 'evidence' },
  { key: 'CPC', name: 'Code of Civil Procedure, 1908', re: 'CPC|C\\.P\\.C\\.?|Code of Civil Procedure(?:,? 1908)?|दिवाणी प्रक्रिया संहिता|सिविल प्रक्रिया संहिता', max: 158 },
  { key: 'ICA', name: 'Indian Contract Act, 1872', re: 'Indian Contract Act(?:,? 1872)?|Contract Act(?:,? 1872)?|भारतीय संविदा अधिनियम', max: 238, repealed: [[76, 123, 'moved to the Sale of Goods Act, 1930'], [239, 266, 'moved to the Indian Partnership Act, 1932']] },
  { key: 'SRA', name: 'Specific Relief Act, 1963', re: 'Specific Relief Act(?:,? 1963)?', max: 44 },
  { key: 'ACA', name: 'Arbitration and Conciliation Act, 1996', re: 'Arbitration (?:and|&) Conciliation Act(?:,? 1996)?|Arbitration Act(?:,? 1996)?', max: 87 },
  { key: 'NIA', name: 'Negotiable Instruments Act, 1881', re: 'N\\.?\\s?I\\.? Act|Negotiable Instruments Act(?:,? 1881)?', max: 147 },
  { key: 'DPDP', name: 'Digital Personal Data Protection Act, 2023', re: 'DPDP Act|Digital Personal Data Protection Act(?:,? 2023)?', max: 44 },
  { key: 'CA13', name: 'Companies Act, 2013', re: 'Companies Act(?:,? 2013)', max: 470 },
  { key: 'ITA', name: 'Information Technology Act, 2000', re: 'I\\.?T\\.? Act(?:,? 2000)?|Information Technology Act(?:,? 2000)?', max: 90, notes: { '66A': 'struck down in Shreya Singhal v. Union of India (2015)' } },
  { key: 'LIM', name: 'Limitation Act, 1963', re: 'Limitation Act(?:,? 1963)?', max: 32 },
  { key: 'TPA', name: 'Transfer of Property Act, 1882', re: 'Transfer of Property Act(?:,? 1882)?|T\\.?P\\.? Act', max: 137 },
  { key: 'HMA', name: 'Hindu Marriage Act, 1955', re: 'Hindu Marriage Act(?:,? 1955)?', max: 30 },
  { key: 'DVA', name: 'Protection of Women from Domestic Violence Act, 2005', re: 'Domestic Violence Act(?:,? 2005)?|D\\.?V\\.? Act|PWDVA', max: 37 },
  { key: 'CPA', name: 'Consumer Protection Act, 2019', re: 'Consumer Protection Act(?:,? 2019)', max: 107 },
  { key: 'RERA', name: 'Real Estate (Regulation and Development) Act, 2016', re: 'RERA|Real Estate \\(Regulation and Development\\) Act(?:,? 2016)?', max: 92 },
  { key: 'POCSO', name: 'Protection of Children from Sexual Offences Act, 2012', re: 'POCSO(?: Act)?', max: 46 },
  { key: 'NDPS', name: 'Narcotic Drugs and Psychotropic Substances Act, 1985', re: 'NDPS(?: Act)?', max: 83 },
  { key: 'PMLA', name: 'Prevention of Money-laundering Act, 2002', re: 'PMLA|Prevention of Money[- ]?Laundering Act(?:,? 2002)?', max: 75 },
  { key: 'PCA', name: 'Prevention of Corruption Act, 1988', re: 'Prevention of Corruption Act(?:,? 1988)?|P\\.?C\\.? Act', max: 31 },
];
// Common old → new code equivalents, offered when a draft uses the wrong code.
const MAP_OLD_NEW = {
  IPC: { 34: '3(5) BNS', 120: '61 BNS', '120B': '61(2) BNS', 302: '103 BNS', 304: '105 BNS', '304B': '80 BNS', 307: '109 BNS', 323: '115(2) BNS', 354: '74 BNS', 376: '64 BNS', 379: '303(2) BNS', 406: '316(2) BNS', 420: '318(4) BNS', 467: '338 BNS', 468: '336(3) BNS', 471: '340(2) BNS', '498A': '85 BNS', 506: '351 BNS', 509: '79 BNS' },
  CrPC: { 41: '35 BNSS', '41A': '35(3) BNSS', 125: '144 BNSS', 154: '173 BNSS', '156(3)': '175(3) BNSS', 161: '180 BNSS', 164: '183 BNSS', 173: '193 BNSS', 200: '223 BNSS', 227: '250 BNSS', 239: '262 BNSS', 437: '480 BNSS', 438: '482 BNSS', 439: '483 BNSS', 482: '528 BNSS' },
  IEA: { '65B': '63 BSA', 27: '23(2) BSA', 45: '39 BSA', 114: '119 BSA' },
};
const PAIR = { IPC: 'BNS', CrPC: 'BNSS', IEA: 'BSA', BNS: 'IPC', BNSS: 'CrPC', BSA: 'IEA' };

const ACT_ALT = ACTS.map(a => `(?<${a.key}>${a.re})`).join('|');
const NUM = '\\d{1,3}[A-Z]{0,3}(?:\\(\\d{1,3}[A-Za-z]?\\))*(?:\\([a-z]{1,4}\\))*';
const SEC_RE = new RegExp(`(?:\\b(?:Sections?|Secs?\\.|S\\.|u\\/s\\.?|U\\/S\\.?|under section)|धारा|धाराओं|कलम|कलमे)\\s*(${NUM}(?:\\s*(?:,|and|&|or|\\/|r\\/w|read with|व|आणि|तथा|और)\\s*${NUM})*)\\s*(?:,?\\s*(?:of|under)?\\s*(?:the\\s+)?)(?:${ACT_ALT})`, 'giu');
const ORDER_RE = /\bOrder\s+([IVXLC]{1,6}|\d{1,2})\s*,?\s*Rule\s+(\d{1,3}[A-Z]?)\s*(?:of\s+(?:the\s+)?)?(?:CPC|C\.P\.C\.?|Code of Civil Procedure)/gi;
const ART_RE = /\bArticles?\s+(\d{1,3}[A-Z]{0,2}(?:\(\d+\))?(?:\s*(?:,|and|&|\/)\s*\d{1,3}[A-Z]{0,2}(?:\(\d+\))?)*)\s*(?:of\s+(?:the\s+)?)?(?:Constitution|Constitution of India)/gi;

// Party names: runs of capitalised words joined by of/the/and/&, either side of v./vs./versus.
const TOK = "(?:[A-Z][\\w.&'’()\\-]*|M\\/s\\.?)";
const SIDE = TOK + '(?:\\s+(?:of|the|and|&|for)\\s+' + TOK + '|\\s+' + TOK + ')*';
const CASE_NAME = '(' + SIDE + '\\s+(?:v\\.|vs\\.?|versus|v\\/s)\\s+' + SIDE + ')';
const cleanName = n => { const i = n.search(/\s(?:v\.|vs\.?|versus|v\/s)\s/); if (i > 0) { const parts = n.slice(0, i).split(/(?<=\b(?:[A-Z]{2,}|[A-Za-z]{5,}|\d+|\)))\.\s+(?=[A-Z])/); if (parts.length > 1) n = parts[parts.length - 1] + n.slice(i); } return cleanLead(n); };
const cleanLead = n => n.replace(/^(?:In|See|Also|Further|Thus|Hence|Similarly|Per|Cf\.?|As held in|Relying on)\s+/, '').trim();
const roman = s => { const m = { I: 1, V: 5, X: 10, L: 50, C: 100 }; let n = 0; for (let i = 0; i < s.length; i++) { const a = m[s[i]], b = m[s[i + 1]] || 0; n += a < b ? -a : a; } return n; };
const sentenceAt = (t, i) => { const s = Math.max(t.lastIndexOf('.', i - 1), t.lastIndexOf('\n', i - 1)) + 1; let e = t.indexOf('.', i + 3); if (e < 0 || e - i > 260) e = Math.min(t.length, i + 220); return t.slice(Math.max(s, i - 220), e + 1).replace(/\s+/g, ' ').trim(); };

// Dates of the events in the instruction decide which criminal code applies.
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function datesIn(text) {
  const out = [], t = String(text || '');
  for (const m of t.matchAll(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/g)) { const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])); if (+m[3] > 1950 && +m[3] < 2100 && +m[2] <= 12) out.push(d); }
  for (const m of t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?\s+(\d{4})\b/gi)) out.push(new Date(Date.UTC(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1])));
  for (const m of t.matchAll(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/gi)) out.push(new Date(Date.UTC(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2])));
  return out.filter(d => !isNaN(d));
}
function codeEra(instruction) {
  const ds = datesIn(instruction).filter(d => d <= new Date());
  if (!ds.length) return null;
  const min = Math.min(...ds), max = Math.max(...ds);
  if (min >= CUTOVER) return 'new';
  if (max < CUTOVER) return 'old';
  return 'mixed';
}

function checkSection(act, sec, era) {
  const n = parseInt(sec, 10), base = sec.replace(/\(.*$/, '');
  const r = { status: 'ok', note: '' };
  if (!n || n > act.max) return { status: 'invalid', note: `${act.name} has sections 1 to ${act.max}; section ${base} does not exist.` };
  const rep = (act.repealed || []).find(([a, b]) => n >= a && n <= b);
  if (rep) return { status: 'invalid', note: `Section ${n} of the ${act.name} was repealed (${rep[2]}).` };
  if (act.notes?.[base]) { r.status = 'check'; r.note = `Section ${base}: ${act.notes[base]}.`; }
  if (era === 'new' && act.old && act.kind !== 'procedure') {
    const eq = MAP_OLD_NEW[act.key]?.[base] || MAP_OLD_NEW[act.key]?.[sec];
    r.status = 'check'; r.note = `The events are after 1 July 2024, so the ${PAIR[act.key]} applies, not the ${act.key}${eq ? ` (equivalent: Section ${eq})` : ''}. Fine if cited only as the corresponding old provision.`;
  } else if (era === 'new' && act.key === 'CrPC') {
    const eq = MAP_OLD_NEW.CrPC[base] || MAP_OLD_NEW.CrPC[sec];
    r.status = 'check'; r.note = `Proceedings begun after 1 July 2024 are under the BNSS${eq ? ` (equivalent: Section ${eq})` : ''}; the CrPC applies only to matters pending on that date (s.531 BNSS).`;
  } else if (era === 'old' && act.kind === 'substantive' && !act.old) {
    r.status = 'check'; r.note = 'The events are before 1 July 2024, so the offence is under the IPC; the BNS does not apply to earlier offences.';
  } else if (era === 'old' && act.kind === 'evidence' && !act.old) {
    r.status = 'check'; r.note = 'Evidence in trials begun before 1 July 2024 is under the Indian Evidence Act; check which applies.';
  }
  return r;
}

function extract(text, instruction) {
  const t = String(text || ''), era = codeEra(instruction || ''), items = [], seen = new Set();
  const add = it => { const k = it.type + '|' + it.cite.toLowerCase(); if (seen.has(k)) return; seen.add(k); items.push(it); };
  for (const m of t.matchAll(SEC_RE)) {
    const key = Object.keys(m.groups || {}).find(k => m.groups[k]); const act = ACTS.find(a => a.key === key); if (!act) continue;
    for (const sec of m[1].split(/\s*(?:,|and|&|or|\/|r\/w|read with|व|आणि|तथा|और)\s*/u).filter(Boolean)) {
      add({ type: 'statute', act: act.key, cite: `Section ${sec} ${act.key}`, actName: act.name, context: sentenceAt(t, m.index), ...checkSection(act, sec, era) });
    }
  }
  for (const m of t.matchAll(ORDER_RE)) {
    const o = /\d/.test(m[1]) ? +m[1] : roman(m[1].toUpperCase());
    add({ type: 'statute', act: 'CPC', cite: `Order ${m[1]} Rule ${m[2]} CPC`, actName: 'Code of Civil Procedure, 1908', context: sentenceAt(t, m.index), ...(o >= 1 && o <= 51 ? { status: 'ok', note: '' } : { status: 'invalid', note: 'The CPC First Schedule has Orders I to LI.' }) });
  }
  for (const m of t.matchAll(ART_RE)) for (const a of m[1].split(/\s*(?:,|and|&|\/)\s*/)) {
    const n = parseInt(a, 10);
    add({ type: 'statute', act: 'COI', cite: `Article ${a} of the Constitution`, actName: 'Constitution of India', context: sentenceAt(t, m.index), ...(n >= 1 && n <= 395 ? { status: 'ok', note: '' } : { status: 'invalid', note: 'The Constitution has Articles 1 to 395.' }) });
  }
  // Cases: a reported or neutral citation, with the case name before it when there is one.
  const REP = /(\d{4}\s*Supp\.?\s*\(\d\)\s*SCC\s*\d{1,5}|\(\d{4}\)\s*\d{1,3}\s*(?:SCC|SCR|SCALE|Bom\s?CR|Mh\.?\s?L\.?J\.?|ALL\s?MR|Cri\.?\s?L\.?J\.?)\s*\d{1,5}|\[\d{4}\]\s*\d{1,3}\s*S\.?C\.?R\.?\s*\d{1,5}|\d{4}\s*SCC\s*OnLine\s*[A-Za-z]{2,6}\s*\d{1,6}|AIR\s*\d{4}\s*(?:SC|S\.C\.|Bom|Del|Mad|Cal|All|Ker|Kar|Guj|AP|P&H|Pat|MP|Raj|Ori|Gau|SCW)\s*\d{1,5}|\d{4}\s*INSC\s*\d{1,5}|\d{4}\s*Cri\.?\s?L\.?J\.?\s*\d{1,5}|\d{4}:[A-Z]{2,6}(?:-[A-Z]{1,4})?:\d{1,6}|MANU\/[A-Z]{2}\/\d{3,5}\/\d{4})/g;
  for (const m of t.matchAll(REP)) {
    const before = t.slice(Math.max(0, m.index - 200), m.index);
    const nm0 = before.match(new RegExp(CASE_NAME + '[\\s,(]*$')); const nm = nm0 && [nm0[0], cleanName(nm0[1])];
    add({ type: 'case', cite: ((nm ? nm[1].trim() + ', ' : '') + m[1]).replace(/\s+/g, ' '), name: nm ? nm[1].trim() : '', reporter: m[1].replace(/\s+/g, ' '), context: sentenceAt(t, m.index) });
  }
  // Case names with no citation at all (only a year, or nothing).
  for (const m of t.matchAll(new RegExp(CASE_NAME + '(?:\\s*\\((\\d{4})\\))?(?=[\\s,.;:)])', 'g'))) {
    const name = cleanName(m[1]);
    if (items.some(i => i.type === 'case' && i.name && (i.name.includes(name) || name.includes(i.name)))) continue;
    if (/^(The|This|In|Petitioner|Respondent|Plaintiff|Defendant|Applicant|Complainant|Accused|Appellant)\b/.test(name) && !/State of|Union of India/.test(name)) continue;
    add({ type: 'case', cite: name + (m[2] ? ` (${m[2]})` : ''), name, reporter: '', context: sentenceAt(t, m.index) });
  }
  return { items, era };
}

const VERIFY_SYSTEM = 'You are a meticulous Indian law librarian. You check whether cited judgments are real. Output JSON only.';
function verifyPrompt(cases, search) {
  return `Check each case citation below, taken from AI-written Indian legal drafts. ${search ? 'Use Google Search to look each one up (Indian Kanoon, SCC Online, court websites, LiveLaw, Bar & Bench).' : 'You cannot search the web, so rely on what you know and say so.'}
For each, decide:
- "verified": you are confident this judgment exists with these parties${search ? ' and you found it' : ''}, and the citation (year, volume, reporter, page) matches it.
- "unverified": it may exist but you cannot confirm the parties or the citation, or the citation details look wrong.
- "likely_fabricated": no such judgment appears to exist, or the citation points to a different case.
Also say whether the judgment supports the point it is cited for, if you know.

${cases.map((c, i) => `${i + 1}. ${c.cite}\n   Cited for: ${c.context.slice(0, 300)}`).join('\n')}

Return JSON only: {"results":[{"n":1,"status":"verified|unverified|likely_fabricated","correct_citation":"the correct citation if you know it, else empty","supports_point":"yes|no|unknown","note":"one short sentence${search ? ', with the source you found' : ''}"}]}`;
}

const api = { extract, verifyPrompt, VERIFY_SYSTEM, codeEra, datesIn, ACTS, CUTOVER };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Cites = api;
})(typeof window !== 'undefined' ? window : globalThis);
