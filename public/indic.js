// Indic text tools for case files: script and language detection, legacy-font (Kruti Dev) conversion,
// repair of text that PDF extraction scrambled, and token counts by script. No dependencies.
// Works in the browser (window.Indic) and in Node (module.exports) for tests.
(function (root) {
  'use strict';

  // ---------- scripts ----------
  const SCRIPTS = [
    { id: 'Devanagari', re: /[ऀ-ॿ꣠-ꣿ]/, tpc: 0.5 },
    { id: 'Bengali', re: /[ঀ-৿]/, tpc: 0.5 },
    { id: 'Gurmukhi', re: /[਀-੿]/, tpc: 0.5 },
    { id: 'Gujarati', re: /[઀-૿]/, tpc: 0.5 },
    { id: 'Odia', re: /[଀-୿]/, tpc: 0.55 },
    { id: 'Tamil', re: /[஀-௿]/, tpc: 0.5 },
    { id: 'Telugu', re: /[ఀ-౿]/, tpc: 0.55 },
    { id: 'Kannada', re: /[ಀ-೿]/, tpc: 0.55 },
    { id: 'Malayalam', re: /[ഀ-ൿ]/, tpc: 0.55 },
    { id: 'Ol Chiki', re: /[᱐-᱿]/, tpc: 0.8 },
    { id: 'Meetei Mayek', re: /[ꯀ-꯿ꫠ-꫿]/, tpc: 0.8 },
    { id: 'Perso-Arabic', re: /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/, tpc: 0.45 },
    { id: 'Latin', re: /[A-Za-zÀ-ɏ]/, tpc: 0.25 },
  ];
  const scriptOf = ch => { for (const s of SCRIPTS) if (s.re.test(ch)) return s.id; return null; };

  // Count characters and estimated tokens per script. Digits, spaces and punctuation are counted as "Other".
  function byScript(text) {
    const out = {};
    for (const ch of String(text || '')) {
      if (/\s/.test(ch)) continue;
      const id = scriptOf(ch) || 'Other';
      (out[id] = out[id] || { chars: 0, tokens: 0 }).chars++;
    }
    for (const [id, v] of Object.entries(out)) {
      const s = SCRIPTS.find(x => x.id === id);
      v.tokens = Math.ceil(v.chars * (s ? s.tpc : 0.3));
    }
    return out;
  }

  // ---------- language guess within a script ----------
  const count = (t, re) => (t.match(re) || []).length;
  function guessLanguage(script, text) {
    const t = ' ' + text.replace(/\s+/g, ' ') + ' ';
    if (script === 'Devanagari') {
      const mr = count(t, / (आहे|आहेत|आणि|मध्ये|नाही|यांच्या|यांनी|करण्यात|असे|हे|व|तसेच|रोजी|केले|त्यांनी)[ ,.।]/g) + count(t, /ळ/g) * 0.5 + count(t, /च्या /g);
      const hi = count(t, / (है|हैं|और|में|नहीं|का|की|के|को|से|था|थी|गया|किया|द्वारा|तथा)[ ,.।]/g);
      const ne = count(t, / (छ|छन्|गरेको|गर्न|हुने|भएको|तथा|र)[ ,.।]/g);
      const sa = count(t, / (अस्ति|च|इति|एव|तत्|यत्|सः|सा)[ ,.।]/g);
      const best = [['Marathi', mr], ['Hindi', hi], ['Nepali', ne * 0.8], ['Sanskrit', sa * 0.7]].sort((a, b) => b[1] - a[1]);
      return best[0][1] >= 3 ? { language: best[0][0], sure: best[0][1] > 2 * (best[1][1] || 0.5) } : { language: 'Hindi or Marathi', sure: false };
    }
    if (script === 'Bengali') return count(t, /[ৰৱ]/g) > 3 ? { language: 'Assamese', sure: true } : { language: 'Bengali', sure: count(t, /[ৰৱ]/g) === 0 };
    if (script === 'Perso-Arabic') {
      if (count(t, /[ٲٕ]/g) > 2) return { language: 'Kashmiri', sure: true };
      if (count(t, /[ڄڃٻڀٺٽڙڳڱ]/g) > 3) return { language: 'Sindhi', sure: true };
      return { language: 'Urdu', sure: count(t, /[ںےٹڈڑ]/g) > 3 };
    }
    const one = { Gurmukhi: 'Punjabi', Gujarati: 'Gujarati', Odia: 'Odia', Tamil: 'Tamil', Telugu: 'Telugu', Kannada: 'Kannada', Malayalam: 'Malayalam', 'Ol Chiki': 'Santali', 'Meetei Mayek': 'Manipuri', Latin: 'English' };
    return { language: one[script] || script, sure: true };
  }

  // ---------- legacy (non-Unicode) Hindi/Marathi fonts ----------
  // Kruti Dev text extracted from a PDF or Word file shows up as Latin letters: "dk" (का), "gS" (है), "vkSj" (और), "esa" (में).
  const KRUTI_WORDS = new Set(['dk', 'ds', 'dh', 'gS', 'gSa', 'esa', 'fd', 'vkSj', ';g', 'ugha', 'bl', 'mlds', 'ij', 'rFkk', 'Fkk', 'Fkh', 'x;k', 'fd;k', 'djus', 'gks', 'vkSj', 'ls', 'dks', 'vkgs', 'o', 'ukgh', 'R;kauh', ';kaP;k', 'dsys', 'jksth', 'vkf.k', 'Hkkjrh;', 'U;k;ky;', '/kkjk', 'iqfyl', 'Fkkuk', 'izFke', 'lwpuk', 'fjiksVZ', 'vfHk;qDr', 'vkjksih', 'fnukad']);
  const EN_WORDS = new Set(['the', 'of', 'and', 'to', 'in', 'is', 'that', 'for', 'on', 'by', 'with', 'as', 'was', 'be', 'this', 'are', 'or', 'an', 'at', 'from', 'which', 'it', 'not', 'has', 'shall', 'said', 'court', 'section', 'act']);
  function legacyScore(text) {
    const words = String(text).split(/\s+/).filter(Boolean).slice(0, 6000);
    if (!words.length) return { kruti: 0, english: 0, odd: 0 };
    let k = 0, e = 0, odd = 0;
    for (const w of words) {
      const c = w.replace(/^[("'‘“]+|[)"',.:’”]+$/g, '');
      if (KRUTI_WORDS.has(c)) k++;
      if (EN_WORDS.has(c.toLowerCase())) e++;
      if (/[À-ÿ‘-™]/.test(c) && /[a-z]/i.test(c)) odd++;
    }
    return { kruti: k / words.length, english: e / words.length, odd: odd / words.length, words: words.length };
  }
  // Which legacy encoding is it? Kruti Dev can be converted here; Shree-Lipi, DV-TTSurekh and other custom fonts cannot.
  function detectLegacy(text) {
    const latin = count(String(text), /[A-Za-z]/g), indic = count(String(text), /[ऀ-෿]/g);
    if (latin < 200 || indic > latin) return null;
    const s = legacyScore(text);
    if (s.kruti >= 0.04 && s.kruti > s.english * 0.6) return 'Kruti Dev';
    if (s.odd >= 0.12 && s.english < 0.04) return 'Legacy font (Shree-Lipi, DV-TTSurekh or similar)';
    return null;
  }

  // Kruti Dev 010 → Unicode. Longest sequences first; then the pre-base "f" (ि) and the reph "Z" (र्) are moved into Unicode order.
  const KRUTI = [
    ['ñ', '॰'], [')Z', 'र्द्ध'],
    ['å', '०'], ['ƒ', '१'], ['„', '२'], ['…', '३'], ['†', '४'], ['‡', '५'], ['ˆ', '६'], ['‰', '७'], ['Š', '८'], ['‹', '९'],
    ['¶+', 'फ़्'], ['d+', 'क़'], ['[+k', 'ख़'], ['[+', 'ख़्'], ['x+', 'ग़'], ['T+', 'ज़्'], ['t+', 'ज़'], ['M+', 'ड़'], ['<+', 'ढ़'], ['Q+', 'फ़'], [';+', 'य़'], ['j+', 'ऱ'], ['u+', 'ऩ'],
    ['Ùk', 'त्त'], ['Ù', 'त्त्'], ['ä', 'क्त'], ['–', 'दृ'], ['—', 'कृ'], ['é', 'न्न'], ['™', 'न्न्'],
    ['à', 'ह्न'], ['á', 'ह्य'], ['â', 'हृ'], ['ã', 'ह्म'], ['ºz', 'ह्र'], ['º', 'ह्'], ['í', 'द्द'], ['{k', 'क्ष'], ['{', 'क्ष्'], ['=', 'त्र'], ['«', 'त्र्'],
    ['Nî', 'छ्य'], ['Vî', 'ट्य'], ['Bî', 'ठ्य'], ['Mî', 'ड्य'], ['<î', 'ढ्य'], ['|', 'द्य'], ['K', 'ज्ञ'], ['}', 'द्व'], ['J', 'श्र'],
    ['Vª', 'ट्र'], ['Mª', 'ड्र'], ['<ª', 'ढ्र'], ['Nª', 'छ्र'], ['Ø', 'क्र'], ['Ý', 'फ्र'], ['nzZ', 'र्द्र'], ['æ', 'द्र'], ['ç', 'प्र'], ['Á', 'प्र'], ['xz', 'ग्र'], ['#', 'रु'], [':', 'रू'],
    ['v‚', 'ऑ'], ['vks', 'ओ'], ['vkS', 'औ'], ['vk', 'आ'], ['v', 'अ'], ['b±', 'ईं'], ['Ã', 'ई'], ['bZ', 'ई'], ['b', 'इ'], ['m', 'उ'], ['Å', 'ऊ'], [',s', 'ऐ'], [',', 'ए'], ['_', 'ऋ'],
    ['ô', 'क्क'], ['d', 'क'], ['Dk', 'क'], ['D', 'क्'], ['[k', 'ख'], ['[', 'ख्'], ['x', 'ग'], ['Xk', 'ग'], ['X', 'ग्'], ['Ä', 'घ'], ['?k', 'घ'], ['?', 'घ्'], ['³', 'ङ'],
    ['pkS', 'चै'], ['p', 'च'], ['Pk', 'च'], ['P', 'च्'], ['N', 'छ'], ['t', 'ज'], ['Tk', 'ज'], ['T', 'ज्'], ['>', 'झ'], ['÷', 'झ्'], ['¥', 'ञ'],
    ['ê', 'ट्ट'], ['ë', 'ट्ठ'], ['V', 'ट'], ['B', 'ठ'], ['ì', 'ड्ड'], ['ï', 'ड्ढ'], ['M', 'ड'], ['<', 'ढ'], ['.k', 'ण'], ['.', 'ण्'],
    ['r', 'त'], ['Rk', 'त'], ['R', 'त्'], ['Fk', 'थ'], ['F', 'थ्'], [')', 'द्ध'], ['n', 'द'], ['/k', 'ध'], ['èk', 'ध'], ['/', 'ध्'], ['è', 'ध्'], ['u', 'न'], ['Uk', 'न'], ['U', 'न्'],
    ['i', 'प'], ['Ik', 'प'], ['I', 'प्'], ['Q', 'फ'], ['¶', 'फ्'], ['c', 'ब'], ['Ck', 'ब'], ['C', 'ब्'], ['Hk', 'भ'], ['H', 'भ्'], ['e', 'म'], ['Ek', 'म'], ['E', 'म्'],
    [';', 'य'], ['¸', 'य्'], ['j', 'र'], ['y', 'ल'], ['Yk', 'ल'], ['Y', 'ल्'], ['G', 'ळ'], ['o', 'व'], ['Ok', 'व'], ['O', 'व्'],
    ["'k", 'श'], ["'", 'श्'], ['"k', 'ष'], ['"', 'ष्'], ['l', 'स'], ['Lk', 'स'], ['L', 'स्'], ['g', 'ह'],
    ['È', 'ीं'], ['z', '्र'], ['Ì', 'द्द'], ['Í', 'ट्ट'], ['Î', 'ट्ठ'], ['Ï', 'ड्ड'], ['Ñ', 'कृ'], ['Ò', 'भ'], ['Ó', '्य'], ['Ô', 'ड्ढ'], ['Ö', 'झ्'], ['Ü', 'श्'], ['ª', '्र'], ['î', '्य'],
    ['‚', 'ॉ'], ['¨', 'ो'], ['ks', 'ो'], ['©', 'ौ'], ['kS', 'ौ'], ['k', 'ा'], ['h', 'ी'], ['q', 'ु'], ['w', 'ू'], ['`', 'ृ'], ['s', 'े'], ['S', 'ै'],
    ['a', 'ं'], ['¡', 'ँ'], ['%', 'ः'], ['W', 'ॅ'], ['•', 'ऽ'], ['·', 'ऽ'], ['~', '्'], ['+', '़'], ['A', '।'], ['\\', '?'], [']', ','], ['-', '.'], ['&', '-'], ['^', '‘'], ['*', '’'],
  ];
  const KEYS = KRUTI.map(k => k[0]).sort((a, b) => b.length - a.length);
  const MAP = new Map(KRUTI);
  const KRE = new RegExp(KEYS.map(k => k.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')).join('|'), 'g');
  const CONS = '[\\u0915-\\u0939\\u0958-\\u095F\\u0960\\u0961\\u0933]\\u093C?';
  const CLUSTER = `(?:${CONS}\\u094D)*${CONS}`;
  // Typing shortcuts that must be normalised before the main pass.
  const PRE = [['Q+Z', 'QZ+'], ['sas', 'sa'], ['aa', 'a'], ['ZZ', 'Z'], ['=kk', '=k'], ['f=k', 'f='], ['±', 'Zं'], ['Ê', 'ीZ']];
  function krutiLine(line) {
    let t = line; for (const [a, b] of PRE) t = t.split(a).join(b);
    t = t.replace(KRE, m => MAP.get(m));
    t = t.replace(new RegExp(`f(${CLUSTER})`, 'g'), '$1ि');                          // pre-base i-matra
    t = t.replace(new RegExp(`(${CLUSTER}[\\u093E-\\u094C\\u0962\\u0963]*)Z`, 'g'), 'र्$1');   // reph
    return t.replace(/Z/g, 'र्').replace(/f/g, 'ि');
  }
  // Convert only the lines that look like Kruti Dev, so English passages in the same file stay as they are.
  function krutiToUnicode(text) {
    let changed = 0;
    const out = String(text).split('\n').map(line => {
      const s = legacyScore(line);
      const looks = s.words >= 2 ? s.kruti >= 0.05 && s.english < 0.25 : /^[^A-Za-z]*$/.test(line) ? false : KRUTI_WORDS.has(line.trim());
      if (!looks) return line;
      changed++; return krutiLine(line);
    });
    return { text: out.join('\n'), lines: changed };
  }

  // ---------- broken Unicode from PDF extraction ----------
  const PREBASE = '[\\u093F\\u09BF\\u09C7\\u09C8\\u0A3F\\u0ABF\\u0B47\\u0B48\\u0B4B\\u0BC6-\\u0BC8\\u0D46-\\u0D48]';
  const NUKTA = '[\\u093C\\u09BC\\u0A3C\\u0ABC\\u0B3C]';
  const VIRAMA = '[\\u094D\\u09CD\\u0A4D\\u0ACD\\u0B4D\\u0BCD\\u0D4D]';
  const ILETTER = '[\\u0915-\\u0939\\u0958-\\u095F\\u0995-\\u09B9\\u09DC-\\u09DF\\u0A15-\\u0A39\\u0A59-\\u0A5E\\u0A95-\\u0AB9\\u0B15-\\u0B39\\u0B5C\\u0B5D\\u0B95-\\u0BB9\\u0D15-\\u0D39]';
  const ICLUSTER = `(?:${ILETTER}${NUKTA}?${VIRAMA})*${ILETTER}${NUKTA}?`;
  const isMark = c => /\p{M}/u.test(c);
  const isIndicLetter = c => /[ऀ-෿]/.test(c) && /\p{L}/u.test(c);
  // Share of combining signs in an impossible position (after a space, at the start, or a pre-base sign after a vowel letter),
  // plus private-use and replacement characters: all signs of a font with a broken Unicode map.
  function garbleScore(text) {
    const t = String(text); let marks = 0, bad = 0, indic = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (/[ऀ-෿]/.test(c)) indic++;
      if (/[-�]/.test(c)) bad += 2;
      if (!/[ऀ-෿]/.test(c) || !isMark(c)) continue;
      marks++;
      const p = t[i - 1] || ' ';
      if (!isMark(p) && !isIndicLetter(p)) bad++;
      else if (new RegExp(PREBASE).test(c) && (/[अ-औঅ-ঔਅ-ਔઅ-ઔଅ-ଔஅ-ஔഅ-ഔ]/.test(p) || (isMark(p) && !new RegExp(NUKTA).test(p)))) bad++;
      else if (c === '्' && p === 'र' && !/[क-ह]/.test(t[i + 1] || ' ')) bad++;   // reph left after its syllable: "कतार्"
    }
    return { indic, marks, score: marks ? bad / marks : 0 };
  }
  function repair(text) {
    let t = String(text);
    const before = garbleScore(t).score;
    t = t.replace(new RegExp(`(^|[^\\p{L}\\p{M}]|[\\u093E-\\u094C\\u09BE-\\u09CC\\u0ABE-\\u0ACC]|[\\u0905-\\u0914\\u0985-\\u0994\\u0A05-\\u0A14\\u0A85-\\u0A94\\u0B05-\\u0B14\\u0B85-\\u0B94\\u0D05-\\u0D14])(${PREBASE})(${ICLUSTER})`, 'gmu'), '$1$3$2'); // "िक" → "कि"
    t = t.replace(/(\p{L}|\p{M})[ \t]+(?=[ऀ-෿])(\p{M})/gu, '$1$2');                    // "क ा" → "का"
    t = t.replace(new RegExp(`(${ICLUSTER}[\\u093E-\\u094C]*)\\u0930\\u094D(?![\\u0915-\\u0939])`, 'gu'), 'र्$1');   // "कतार्" → "कर्ता"
    const after = garbleScore(t).score;
    return { text: t, before, after, changed: t !== String(text) };
  }

  // ---------- one call for a file ----------
  function analyse(text) {
    const t = String(text || '');
    const legacy = detectLegacy(t);
    const bs = byScript(t);
    const letters = Object.entries(bs).filter(([k]) => k !== 'Other');
    const total = letters.reduce((a, [, v]) => a + v.chars, 0) || 1;
    const scripts = letters.map(([id, v]) => ({ script: id, share: v.chars / total, chars: v.chars, tokens: v.tokens })).sort((a, b) => b.share - a.share).filter(s => s.share >= 0.02);
    const langs = scripts.map(s => ({ ...s, ...guessLanguage(s.script, t) }));
    const g = garbleScore(t);
    return { scripts: langs, legacy, garble: g.indic > 200 ? g.score : 0, indic: langs.some(s => s.script !== 'Latin'), byScript: bs };
  }
  // Read a file's text faithfully: convert Kruti Dev, repair scrambled Unicode, and say what still needs OCR.
  function normalise(text) {
    const notes = []; let t = String(text || ''); let status = 'ok';
    const legacy = detectLegacy(t);
    if (legacy === 'Kruti Dev') { const r = krutiToUnicode(t); t = r.text; notes.push(`Converted ${r.lines} line${r.lines === 1 ? '' : 's'} from the Kruti Dev font to Unicode. Check names and conjuncts against the original.`); status = 'converted'; }
    else if (legacy) { notes.push(`${legacy} detected. This font cannot be converted reliably; the text the models would read is gibberish. Run OCR on this file, or export it again as Unicode.`); status = 'needs-ocr'; }
    if (status !== 'needs-ocr') {
      const g = garbleScore(t);
      if (g.indic > 200 && g.score > 0.03) {
        const r = repair(t);
        if (r.changed) { t = r.text; notes.push(`Repaired scrambled characters from the PDF (vowel signs out of order or split off). ${Math.round(r.before * 100)}% of signs were misplaced, ${Math.round(r.after * 100)}% remain.`); if (status === 'ok') status = 'repaired'; }
        if (r.after > 0.06) { notes.push('The PDF text is still scrambled (its font has a broken Unicode map). Run OCR on this file for a faithful reading.'); status = 'needs-ocr'; }
      }
    }
    return { text: t, status, notes, info: analyse(t) };
  }

  const api = { analyse, normalise, byScript, detectLegacy, krutiToUnicode, krutiLine, repair, garbleScore, guessLanguage, SCRIPTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Indic = api;
})(typeof window !== 'undefined' ? window : globalThis);
