// Court-ready export: turns a model's markdown-ish draft into a Word (.docx) file or a print-ready HTML page.
// No dependencies: the .docx is written as Office Open XML and zipped with Node's built-in zlib.
'use strict';
const zlib = require('zlib');

// ---------- options ----------
const DEFAULTS = {
  fontSize: 14,          // pt; most Indian High Courts ask for 14 body text
  lineSpacing: 1.5,
  marginLeftIn: 1.75,    // wider left margin for binding
  marginOtherIn: 1,
  pageNumbers: true,
  signature: true,
  advocate: '', enrolment: '', advocateFor: '', place: '', firm: '',
  lang: 'en-IN',         // BCP-47 code of the output language, e.g. hi-IN, ta-IN, ur-IN
  rtl: null,             // true for Urdu / Sindhi / Kashmiri; null = detect from the text
};
const opt = o => ({ ...DEFAULTS, ...(o || {}) });

// ---------- parsing ----------
// Numbers in any script (1. ١. १. ௧.), (a), (iv), and Indic or Urdu letters in brackets: (क) (அ) (ا)
const NUM_RE = /^((?:\p{Nd}+\.)+\p{Nd}*|\p{Nd}+[.)]|\([a-z]{1,3}\)|\([ivxlc]+\)|\([^\x00-\x7F\s()]{1,4}\)|[a-z][.)]|[ivxlc]+[.)])\s+/iu;
const CENTRE_WORDS = /^(versus|vs\.?|v\/s\.?|v\.|and|between|in the matter of:?|index|synopsis|prayer|verification|affidavit|list of dates(?: and events)?|बनाम|विरुद्ध|विरूद्ध|विरुध्द|প্রতি|বনাম|বিরুদ্ধে|வெர்சஸ்|எதிர்|ಮತ್ತು ವಿರುದ್ಧ|ವಿರುದ್ಧ|వర్సెస్|వర్సస్|వ్యతిరేకంగా|വേഴ്സസ്|എതിരെ|વિરુદ્ધ|ਬਨਾਮ|ବନାମ|ବିରୁଦ୍ଧରେ|بنام|بمقابلہ|بمقابل|प्रार्थना|सत्यापन|शपथ\s?पत्र|शपथपत्र)$/iu;

// ---------- scripts and direction ----------
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LETTER = /\p{L}/gu;
const count = (s, re) => (String(s).match(re) || []).length;
// A paragraph is right-to-left when most of its letters are Arabic-script (Urdu, Sindhi, Kashmiri).
const isRtl = s => { const l = count(s, LETTER); return l > 0 && count(s, ARABIC) / l > 0.5; };
const SCRIPTS = [
  ['deva', /[\u0900-\u097F\uA8E0-\uA8FF]/, 'Noto Serif Devanagari'], ['beng', /[\u0980-\u09FF]/, 'Noto Serif Bengali'],
  ['guru', /[\u0A00-\u0A7F]/, 'Noto Serif Gurmukhi'], ['gujr', /[\u0A80-\u0AFF]/, 'Noto Serif Gujarati'],
  ['orya', /[\u0B00-\u0B7F]/, 'Noto Serif Oriya'], ['taml', /[\u0B80-\u0BFF]/, 'Noto Serif Tamil'],
  ['telu', /[\u0C00-\u0C7F]/, 'Noto Serif Telugu'], ['knda', /[\u0C80-\u0CFF]/, 'Noto Serif Kannada'],
  ['mlym', /[\u0D00-\u0D7F]/, 'Noto Serif Malayalam'], ['olck', /[\u1C50-\u1C7F]/, 'Noto Sans Ol Chiki'],
  ['mtei', /[\uABC0-\uABFF\uAAE0-\uAAFF]/, 'Noto Sans Meetei Mayek'], ['arab', /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/, null],
];
const scriptsIn = t => SCRIPTS.filter(([, re]) => re.test(t));
// Urdu and Kashmiri are read in Nastaliq; Sindhi in Naskh.
const nastaliq = o => /^(ur|ks)\b/i.test(o.lang || '');
const docRtl = (o, text) => (o.rtl == null ? isRtl(text) : !!o.rtl);

function inline(s) {
  // **bold**, __bold__, *italic*, _italic_ ; strips markdown escapes and code ticks
  s = s.replace(/\\([*_#|`~\[\]\\-])/g, '$1').replace(/`([^`]*)`/g, '$1');
  const runs = []; const re = /(\*\*|__)(.+?)\1|(\*|_)(?=\S)(.+?)(?<=\S)\3/g; let last = 0, m;
  while ((m = re.exec(s))) {
    if (m[3] === '_' && /\w/.test(s[m.index - 1] || '')) continue; // snake_case, not italics
    if (m.index > last) runs.push({ text: s.slice(last, m.index) });
    if (m[2] != null) runs.push(...inline(m[2]).map(r => ({ ...r, b: true })));
    else runs.push(...inline(m[4]).map(r => ({ ...r, i: true })));
    last = re.lastIndex;
  }
  if (last < s.length) runs.push({ text: s.slice(last) });
  return runs.filter(r => r.text);
}
const plain = s => s.replace(/\*\*|__|[*_`]/g, '').trim();
function isCaps(s) {
  const t = plain(s); const letters = t.replace(/[^A-Za-z]/g, '');
  return letters.length >= 3 && t.length <= 110 && letters === letters.toUpperCase() && !/[.;:]\s*$/.test(t.replace(/(No|NO)\.\s*\d.*$/, ''));
}

function parse(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const blocks = []; let para = null;
  const flush = () => { if (para) { blocks.push(para); para = null; } };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]; const line = raw.trim();
    if (!line) { flush(); continue; }
    if (/^(```|~~~)/.test(line)) { flush(); continue; }
    if (/^([-*_]\s*){3,}$/.test(line)) { flush(); blocks.push({ type: 'rule' }); continue; }
    // table: consecutive lines starting with |
    if (line.startsWith('|')) {
      flush(); const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const r = lines[i].trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        if (!r.every(c => /^:?-{2,}:?$/.test(c) || c === '')) rows.push(r.map(inline));
        i++;
      }
      i--; if (rows.length) blocks.push({ type: 'table', rows }); continue;
    }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); blocks.push({ type: 'heading', level: m[1].length, runs: inline(m[2].replace(/\s+#+$/, '')) }); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { flush(); blocks.push({ type: 'para', indent: 1, runs: inline(m[1]) }); continue; }
    if ((m = raw.match(/^(\s*)[-*+•]\s+(.*)$/))) { flush(); blocks.push({ type: 'list', marker: '•', level: Math.min(3, Math.floor(m[1].length / 2)), runs: inline(m[2]) }); continue; }
    if ((m = line.match(NUM_RE))) { flush(); blocks.push({ type: 'num', marker: m[1], level: Math.min(3, Math.floor((raw.length - raw.trimStart().length) / 2) + (/^\(/.test(m[1]) ? 1 : 0)), runs: inline(line.slice(m[0].length)) }); continue; }
    if (isCaps(line) || CENTRE_WORDS.test(plain(line))) { flush(); blocks.push({ type: 'centre', runs: inline(line), bold: true }); continue; }
    // signature-like right block lines ("Advocate for the Petitioner", "Through")
    if (para && para.runs.length) { para.runs.push({ text: ' ' }, ...inline(line)); }
    else para = { type: 'para', runs: inline(line) };
    // keep short lines (addresses, cause title parties) as their own paragraph
    if (line.length < 60 && /[,:]$|\.{3}|…|—\s*\w+$|-\s*(petitioner|respondent|applicant|appellant|accused|complainant)s?$/i.test(line)) flush();
  }
  flush();
  return blocks;
}

// ---------- DOCX ----------
const xesc = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const run = (r, extra = {}) => {
  const b = r.b || extra.b, i = r.i || extra.i, sz = extra.sz;
  const rtl = count(r.text, ARABIC) > 0;
  const pr = (rtl ? '<w:rFonts w:cs="Times New Roman"/>' : '') + (b ? '<w:b/><w:bCs/>' : '') + (i ? '<w:i/><w:iCs/>' : '') + (extra.caps ? '<w:caps/>' : '') + (sz ? `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>` : '') + (rtl ? '<w:rtl/>' : '');
  return `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}<w:t xml:space="preserve">${xesc(r.text)}</w:t></w:r>`;
};
// In a right-to-left (w:bidi) paragraph Word reads jc left/right and ind left/right from the reading start, so the same markup mirrors itself.
const P = (runsXml, ppr = '', rtl = false) => {
  if (rtl) { const at = ppr.search(/<w:(spacing|ind|jc)\b/); ppr = at < 0 ? ppr + '<w:bidi/>' : ppr.slice(0, at) + '<w:bidi/>' + ppr.slice(at); }   // schema order: bidi sits before spacing, ind and jc
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${runsXml}</w:p>`; };
const blockText = bl => (bl.runs || []).map(r => r.text).join('') + (bl.rows ? bl.rows.flat(2).map(r => r.text).join('') : '');
const TWIP = 1440;

function docxBody(blocks, o) {
  const half = o.fontSize * 2;
  const out = [];
  for (const bl of blocks) {
    const rtl = isRtl(blockText(bl));
    if (bl.type === 'heading') {
      const centre = bl.level <= 2;
      const sz = bl.level === 1 ? half + 2 : half;
      out.push(P(bl.runs.map(r => run(r, { b: true, sz })).join(''), `<w:keepNext/>${centre ? '<w:jc w:val="center"/>' : '<w:jc w:val="left"/>'}<w:spacing w:before="240" w:after="120"/>`, rtl));
    } else if (bl.type === 'centre') {
      out.push(P(bl.runs.map(r => run(r, { b: bl.bold })).join(''), '<w:keepNext/><w:jc w:val="center"/><w:spacing w:before="60" w:after="60"/>', rtl));
    } else if (bl.type === 'num' || bl.type === 'list') {
      const left = 720 * (bl.level + 1), hang = bl.type === 'list' ? 360 : 720;
      out.push(P(run({ text: bl.marker }) + '<w:r><w:tab/></w:r>' + bl.runs.map(r => run(r)).join(''), `<w:tabs><w:tab w:val="left" w:pos="${left}"/></w:tabs><w:ind w:left="${left}" w:hanging="${hang}"/><w:jc w:val="both"/>`, rtl));
    } else if (bl.type === 'para') {
      out.push(P(bl.runs.map(r => run(r)).join(''), `${bl.indent ? '<w:ind w:left="720" w:right="720"/>' : ''}<w:jc w:val="both"/>`, rtl));
    } else if (bl.type === 'rule') {
      out.push(P('', '<w:spacing w:after="0"/>'));
    } else if (bl.type === 'table') {
      const cols = Math.max(...bl.rows.map(r => r.length));
      const border = '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`).join('') + '</w:tblBorders>';
      const rows = bl.rows.map((r, ri) => `<w:tr>${ri === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${Array.from({ length: cols }, (_, ci) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${P((r[ci] || []).map(x => run(x, { b: ri === 0 })).join(''), '<w:spacing w:before="40" w:after="40" w:line="276" w:lineRule="auto"/><w:jc w:val="left"/>', isRtl((r[ci] || []).map(x => x.text).join('')))}</w:tc>`).join('')}</w:tr>`).join('');
      out.push(`<w:tbl><w:tblPr>${rtl ? '<w:bidiVisual/>' : ''}<w:tblW w:w="5000" w:type="pct"/>${border}<w:tblLayout w:type="autofit"/></w:tblPr><w:tblGrid>${'<w:gridCol/>'.repeat(cols)}</w:tblGrid>${rows}</w:tbl>`, P(''));
    }
  }
  if (o.signature) out.push(...signatureXml(o, o._rtl));
  return out.join('');
}
function signatureLines(o) {
  return {
    left: [`Place: ${o.place || '__________'}`, `Date: ${o.date || '__________'}`],
    right: [o.firm, o.advocate || '(Name of Advocate)', `Advocate${o.advocateFor ? ' for the ' + o.advocateFor : ''}`, `Enrolment No. ${o.enrolment || '__________'}`].filter(Boolean),
  };
}
function signatureXml(o, rtl) {
  const s = signatureLines(o);
  return [P('', '<w:spacing w:before="480"/>'),
    // The signature lines are English, so they stay left-to-right; in a right-to-left document the two sides swap.
    ...s.left.map(t => P(run({ text: t }), `<w:keepNext/><w:jc w:val="${rtl ? 'right' : 'left'}"/><w:spacing w:after="0"/>`)),
    P('', '<w:keepNext/><w:spacing w:before="360" w:after="0"/>'),
    ...s.right.map((t, i) => P(run({ text: t, b: i === (o.firm ? 1 : 0) }), `<w:keepNext/><w:jc w:val="${rtl ? 'left' : 'right'}"/><w:spacing w:after="0"/>`))];
}

function buildDocx(text, title, options) {
  const o = opt(options), blocks = parse(text);
  const rtl = (o._rtl = docRtl(o, text));
  const half = o.fontSize * 2, line = Math.round(240 * o.lineSpacing);
  // Binding margin goes on the side where reading starts: right for Urdu, Sindhi and Kashmiri.
  const bind = Math.round(TWIP * o.marginLeftIn), other = Math.round(TWIP * o.marginOtherIn);
  const sect = `<w:sectPr>${o.pageNumbers ? '<w:footerReference w:type="default" r:id="rIdFooter1"/>' : ''}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${other}" w:right="${rtl ? bind : other}" w:bottom="${other}" w:left="${rtl ? other : bind}" w:header="720" w:footer="567" w:gutter="0"/>${rtl ? '<w:bidi/>' : ''}</w:sectPr>`;
  // Complex-script font: Nirmala UI ships with Windows 10/11 and covers every Indic script used here (and Ol Chiki, Meetei Mayek);
  // Arabic-script text uses Times New Roman (Naskh), which also ships with Windows. Word substitutes per character if a glyph is missing.
  const cs = rtl ? 'Times New Roman' : (scriptsIn(text).some(([k]) => k !== 'arab') ? 'Nirmala UI' : 'Times New Roman');
  const langAttr = `w:val="en-IN"${/^en/i.test(o.lang) ? '' : ` w:bidi="${xesc(o.lang)}"`}`;
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const files = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    'docProps/core.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xesc(title || 'Draft')}</dc:title><dc:creator>Jurinex Drafting Test Lab</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().slice(0, 19)}Z</dcterms:created></cp:coreProperties>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/><Relationship Id="rIdFooter1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>`,
    'word/settings.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings ${NS}><w:updateFields w:val="true"/><w:defaultTabStop w:val="720"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="${cs}" w:eastAsia="Times New Roman"/><w:sz w:val="${half}"/><w:szCs w:val="${half}"/><w:lang ${langAttr}/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="${line}" w:lineRule="auto"/><w:widowControl/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`,
    'word/footer1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${NS}><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${docxBody(blocks, o)}${sect}</w:body></w:document>`,
  };
  return zip(Object.entries(files).map(([name, s]) => ({ name, data: Buffer.from(s, 'utf8') })));
}

// ---------- minimal ZIP writer ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(entries) {
  const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const locals = [], centrals = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), comp = zlib.deflateRawSync(e.data), crc = crc32(e.data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8); lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10); ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp); centrals.push(ch, name); offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ---------- print-ready HTML (browser "Save as PDF") ----------
const hesc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hruns = runs => runs.map(r => { let t = hesc(r.text); if (r.i) t = `<i>${t}</i>`; if (r.b) t = `<b>${t}</b>`; return t; }).join('');
function buildHtml(text, title, options) {
  const o = opt(options), blocks = parse(text);
  const rtl = docRtl(o, text), found = scriptsIn(text), urduStyle = nastaliq(o);
  const hasArab = found.some(([k]) => k === 'arab');
  // Web fonts for the scripts actually present; if the PC is offline the browser uses Nirmala UI / Times New Roman instead.
  const families = found.map(([k, , f]) => (k === 'arab' ? (urduStyle ? 'Noto Nastaliq Urdu' : 'Noto Naskh Arabic') : f));
  const fontLink = families.length ? `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?${families.map(f => 'family=' + f.replace(/ /g, '+') + ':wght@400;700').join('&')}&display=swap">` : '';
  const stack = ['"Times New Roman"', ...families.map(f => `"${f}"`), '"Nirmala UI"', ...(hasArab ? (urduStyle ? ['"Urdu Typesetting"', '"Jameel Noori Nastaleeq"'] : []) : []), 'Times', 'serif'].join(',');
  const lh = hasArab && urduStyle ? Math.max(o.lineSpacing, 2.2) : o.lineSpacing;   // Nastaliq needs taller lines
  const bindL = rtl ? o.marginOtherIn : o.marginLeftIn, bindR = rtl ? o.marginLeftIn : o.marginOtherIn;
  const d = bl => (isRtl(blockText(bl)) ? ' dir="rtl"' : rtl ? ' dir="auto"' : '');
  const body = blocks.map(bl => {
    if (bl.type === 'heading') return `<h${Math.min(bl.level, 3)}${d(bl)} class="${bl.level <= 2 ? 'c' : ''}">${hruns(bl.runs)}</h${Math.min(bl.level, 3)}>`;
    if (bl.type === 'centre') return `<p${d(bl)} class="c b keep">${hruns(bl.runs)}</p>`;
    if (bl.type === 'num' || bl.type === 'list') return `<p${d(bl)} class="n" style="margin-inline-start:${(bl.level + 1) * 0.5}in;text-indent:-${bl.type === 'list' ? 0.25 : 0.5}in"><span class="m" style="width:${bl.type === 'list' ? 0.25 : 0.5}in">${hesc(bl.marker)}</span>${hruns(bl.runs)}</p>`;
    if (bl.type === 'para') return `<p${d(bl)}${bl.indent ? ' class="q"' : ''}>${hruns(bl.runs)}</p>`;
    if (bl.type === 'rule') return '<p>&nbsp;</p>';
    if (bl.type === 'table') { const [h, ...rest] = bl.rows; return `<table${d(bl)}><thead><tr>${h.map(c => `<th>${hruns(c)}</th>`).join('')}</tr></thead><tbody>${rest.map(r => `<tr>${r.map(c => `<td>${hruns(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`; }
    return '';
  }).join('\n');
  const s = signatureLines(o);
  const sig = o.signature ? `<div class="sig"><div dir="ltr">${s.left.map(hesc).join('<br>')}</div><div class="r" dir="ltr">${s.right.map((t, i) => (i === (o.firm ? 1 : 0) ? `<b>${hesc(t)}</b>` : hesc(t))).join('<br>')}</div></div>` : '';
  return `<!DOCTYPE html><html lang="${hesc(o.lang || 'en-IN')}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><title>${hesc(title || 'Draft')}</title>${fontLink}<style>
@page{size:A4;margin:${o.marginOtherIn}in ${bindR}in ${o.marginOtherIn}in ${bindL}in;${o.pageNumbers ? '@bottom-center{content:"Page " counter(page) " of " counter(pages);font:11pt "Times New Roman",serif}' : ''}}
body{font:${o.fontSize}pt/${lh} ${stack};color:#000;margin:0;text-align:justify;hyphens:none}
p{margin:0 0 8pt}h1,h2,h3{font-size:${o.fontSize}pt;margin:12pt 0 6pt;break-after:avoid}h1{font-size:${o.fontSize + 1}pt}
.c{text-align:center}.b{font-weight:bold}.keep{break-after:avoid}.q{margin-left:.5in;margin-right:.5in}
.n .m{display:inline-block;text-indent:0}table{border-collapse:collapse;width:100%;margin:6pt 0 10pt;font-size:${o.fontSize - 1}pt;line-height:${hasArab && urduStyle ? 1.9 : 1.25}}tr{break-inside:avoid}th,td{border:1px solid #000;padding:3pt 5pt;text-align:start;vertical-align:top}
.sig{display:flex;justify-content:space-between;align-items:flex-end;margin-top:36pt;break-inside:avoid}.sig .r{text-align:${rtl ? "left" : "right"}}
.bar{position:sticky;top:0;background:#2f3136;color:#fff;padding:10px 16px;font:14px system-ui,sans-serif;direction:ltr;display:flex;gap:12px;align-items:center;justify-content:space-between}
.bar button{font:inherit;padding:8px 14px;border-radius:6px;border:0;background:#bc1b2a;color:#fff;cursor:pointer}
.sheet{max-width:${(8.27 - o.marginLeftIn - o.marginOtherIn).toFixed(2)}in;margin:24px auto;padding:0 16px}
@media print{.bar{display:none}.sheet{max-width:none;margin:0;padding:0}}
</style></head><body><div class="bar"><span>Court format preview · A4 · Times New Roman${families.length ? ' + ' + hesc(families.join(', ')) : ''} ${o.fontSize} pt · ${lh} spacing${rtl ? ' · right-to-left' : ''}. In the print dialog choose <b>Save as PDF</b>, set Margins to <b>Default</b> and untick <b>Headers and footers</b>.</span><button onclick="print()">Print / Save as PDF</button></div><div class="sheet">
${body}
${sig}
</div><script>addEventListener('load',()=>{const go=()=>setTimeout(()=>print(),400);(document.fonts&&document.fonts.ready?Promise.race([document.fonts.ready,new Promise(r=>setTimeout(r,4000))]):Promise.resolve()).then(go)})</script></body></html>`;
}

module.exports = { parse, buildDocx, buildHtml, crc32, DEFAULTS };
