// Jurinex Drafting Test Lab — zero-dependency Node.js server (Node 18+).
// Serves the UI and proxies calls to Claude, GPT and Gemini so API keys never
// hit a third-party page. Run:  node server.js   then open http://localhost:5177
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const exporter = require('./export');
const cites = require('./public/cites');

// ---------- config (.env optional) ----------
loadEnv(path.join(__dirname, '.env'));
const PORT = Number(process.env.PORT || 5177);
const RUNS_DIR = path.join(__dirname, 'runs');
const DEFAULT_MODELS = {
  claude: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
  gpt: process.env.OPENAI_MODEL || 'gpt-6.2-astra',
  gemini: process.env.GEMINI_MODEL || 'gemini-4-carbon',
};
// Starting lists for the model dropdowns. "Load live list" in the app replaces them with what your keys can use.
const MODEL_CATALOG = {
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  gpt: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna'],
  gemini: ['gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.1-pro-preview'],
};
// List prices in USD per 1 million tokens (standard tier, checked 7 Dec 2026). "over" = higher rate when one request's
// input is above that many tokens. Thinking/reasoning tokens are billed as output. Editable in the app's Settings.
const PRICES_CHECKED = '7 Dec 2026';
const PRICES = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.10, out: 0.50, over: { tokens: 100000, in: 0.50, out: 2.50 } },
  'claude-fable-5-2': { in: 8, out: 40 },
  'gpt-6.2-astra': { in: 8, out: 40 },
  'gpt-6.2-sol': { in: 2, out: 10 },
  'gpt-6-luna': { in: 0.10, out: 0.50 },
  'gemini-4-carbon': { in: 4, out: 20 },
  'gemini-3.8-flash': { in: 0.75, out: 3.75 },
  'gemini-3.1-pro-preview': { in: 2, out: 12, over: { tokens: 200000, in: 4, out: 18 } },
};
// Web search fees, USD per 1,000 searches (checked 7 Dec 2026): Claude web search $10, OpenAI web search $10,
// Gemini Grounding with Google Search $14 after 5,000 free a month (one request can run several searches).
const SEARCH_PRICE = { claude: 10, gpt: 10, gemini: 14 };
const USD_INR = Number(process.env.USD_INR || 92.9);  // RBI-range rate, early Dec 2026
// Retired model IDs are swapped for the current default automatically.
const RETIRED = { 'gemini-4-argon': 'gemini-4-carbon' };
for (const k in DEFAULT_MODELS) DEFAULT_MODELS[k] = RETIRED[DEFAULT_MODELS[k]] || DEFAULT_MODELS[k];
// Output limits. Thinking/reasoning tokens count against these too, so they are set to each model family's maximum.
const OUTPUT_LIMIT = {
  claude: Number(process.env.CLAUDE_OUTPUT_LIMIT || 128000),
  gpt: Number(process.env.OPENAI_OUTPUT_LIMIT || 128000),
  gemini: Number(process.env.GEMINI_OUTPUT_LIMIT || 65536),
};
// Input context windows in tokens (checked 7 Dec 2026). Used only to warn before sending large case files. Unknown models use DEFAULT_CONTEXT.
const CONTEXT = {
  'claude-opus-5-5': 1000000, 'claude-sonnet-5-5': 1000000, 'claude-haiku-5-5': 1000000, 'claude-fable-5-2': 1000000,
  'gpt-6.2-astra': 922000, 'gpt-6.2-sol': 922000, 'gpt-6-luna': 400000,
  'gemini-4-carbon': 1048576, 'gemini-3.8-flash': 1048576, 'gemini-3.1-pro-preview': 1048576,
};
const DEFAULT_CONTEXT = Number(process.env.DEFAULT_CONTEXT) || 200000;
const MAX_CONTINUES = Number(process.env.MAX_CONTINUES || 3);
const CONTINUE_PROMPT = 'Your previous reply was cut off by the output limit. Continue exactly where it stopped, from the next word. Do not repeat anything already written and do not add any preface or commentary.';
const ENV_KEYS = {
  claude: process.env.ANTHROPIC_API_KEY || '',
  gpt: process.env.OPENAI_API_KEY || '',
  gemini: process.env.GEMINI_API_KEY || '',
};

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ---------- drafting system prompt (same for every model) ----------
const DRAFT_SYSTEM = `You are a senior legal drafting counsel. Draft the requested legal document in full, ready for a lawyer's review.
- Follow the jurisdiction given; if none is given, state the assumption you make.
- Use a clear structure: title, parties, recitals, definitions, operative clauses, boilerplate, signature/execution blocks, schedules as needed.
- Cite statutes, rules and case law only where you are confident they exist and are correct; never invent citations.
- Mark any fact you had to assume as [ASSUMPTION: ...] and any blank the user must fill as [___].`;

// ---------- transport ----------
// Uses https directly (not fetch) so long drafts are not cut off by fetch's 5-minute timeout.
const transport = {
  post(url, headers, body) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = https.request(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(data) } }, res => {
        let raw = ''; res.setEncoding('utf8');
        res.on('data', c => (raw += c)); res.on('end', () => resolve({ status: res.statusCode, text: raw }));
      });
      req.setTimeout(30 * 60 * 1000, () => req.destroy(new Error('Request timed out after 30 minutes')));
      req.on('error', reject); req.end(data);
    });
  },
  // Server-sent events (streaming). Calls onEvent(eventName, parsedData) per event; resolves with the HTTP status
  // and, for an error status, the raw body.
  stream(url, headers, body, onEvent) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = https.request(url, { method: 'POST', headers: { ...headers, accept: 'text/event-stream', 'content-length': Buffer.byteLength(data) } }, res => {
        let raw = '', buf = ''; res.setEncoding('utf8');
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        res.on('data', c => {
          if (!ok) { raw += c; return; }
          buf += c; let i;
          while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
            let ev = 'message', dl = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('event:')) ev = line.slice(6).trim();
              else if (line.startsWith('data:')) dl.push(line.slice(5).replace(/^ /, ''));
            }
            if (!dl.length) continue;
            let d; try { d = JSON.parse(dl.join('\n')); } catch { continue; }
            try { onEvent(ev, d); } catch (e) { req.destroy(e); }
          }
        });
        res.on('end', () => resolve({ status: res.statusCode, text: raw }));
      });
      // Idle timeout: a stream that sends nothing for 10 minutes is treated as dead.
      req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('No data from the model for 10 minutes')));
      req.on('error', reject); req.end(data);
    });
  },
  get(url, headers) {
    return new Promise((resolve, reject) => {
      const req = https.request(url, { method: 'GET', headers }, res => {
        let raw = ''; res.setEncoding('utf8');
        res.on('data', c => (raw += c)); res.on('end', () => resolve({ status: res.statusCode, text: raw }));
      });
      req.setTimeout(60 * 1000, () => req.destroy(new Error('Model list timed out')));
      req.on('error', reject); req.end();
    });
  },
};

// ---------- live model lists ----------
const MODEL_LISTS = {
  async claude(key) {
    const d = await readJson(await transport.get('https://api.anthropic.com/v1/models?limit=100', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }), 'Claude');
    return (d.data || []).map(m => ({ id: m.id, name: m.display_name || m.id }));
  },
  async gpt(key) {
    const d = await readJson(await transport.get('https://api.openai.com/v1/models', { authorization: `Bearer ${key}` }), 'OpenAI');
    return (d.data || []).map(m => m.id)
      .filter(id => /^(gpt|o\d|chatgpt)/.test(id) && !/(audio|realtime|image|tts|transcribe|embedding|search|moderation|instruct)/.test(id))
      .sort().reverse().map(id => ({ id, name: id }));
  },
  async gemini(key) {
    const d = await readJson(await transport.get('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { 'x-goog-api-key': key }), 'Gemini');
    return (d.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/.test(m.name) && !/(embedding|image|tts|audio|live)/.test(m.name))
      .map(m => ({ id: m.name.replace(/^models\//, ''), name: m.displayName || m.name }));
  },
};

// ---------- prompt generation from a source document ----------
const EXTRACT_SYSTEM = 'You are a meticulous Indian legal analyst. You extract facts from documents exactly, never guessing. Output JSON only.';
function extractPrompt({ chunk, index, total, fileName, fileLabel, sourceNote }) {
  return `This is part ${index} of ${total} of the source document "${fileName || 'document'}"${fileLabel ? ` (${fileLabel})` : ''}.
Extract every fact a lawyer would need to draft a legal document from it: parties (full names, type of entity, addresses, roles), dates, amounts, durations, places, obligations, conditions, governing law and jurisdiction hints, dispute resolution, special requests, and anything unusual. Quote names, numbers and dates exactly.
${sourceNote ? `If this part is not in English, write each fact in English and add the exact original wording in brackets after it, in the original script. Copy names, sections, dates and amounts exactly as written; never paraphrase them.
` : ''}
<part>
${chunk}
</part>

Return JSON: {"facts":["..."],"parties":["..."],"document_kind_hints":["..."],"jurisdiction_hints":["..."]}`;
}
// ---------- suggested drafts ----------
const CATEGORIES = ['Summarisation', 'Drafting', 'Citation', 'Prelitigation', 'Court Ready Documents', 'Grounds', 'Detailed Summary', 'Concise Summary'];
const SUGGEST_SYSTEM = `You are a senior Indian litigation advocate who plans the paperwork for a matter. Output JSON only.`;
function suggestPrompt({ material, files, role, roleLabel, jurisdiction }) {
  return `Read the case material below and suggest the documents an advocate acting for the ${roleLabel || role || 'client'} should draft or prepare next.
${files?.length ? `Files (in order): ${files.map((f, i) => `${i + 1}. ${f.name}${f.label ? ` (${f.label})` : ''}`).join('; ')}\n` : ''}${jurisdiction ? `Jurisdiction given by the user: ${jurisdiction}\n` : ''}
<case_material>
${material}
</case_material>

First work out the type of case, the court or forum, and the stage it has reached. Then suggest 8 to 12 documents for this side, most useful first, specific to these facts, this court and this stage. For example, for an accused who wants an FIR quashed: a quashing petition under Section 528 BNSS, an anticipatory or regular bail application, an affidavit of verification, a list of dates and synopsis, grounds, written submissions, a hearing note, an interim relief application, a table of unverified facts and placeholders. For a respondent: a reply, counter-affidavit, written statement or objections. For an intervenor: an intervention application showing locus standi.
Cover at least five of these categories: ${CATEGORIES.join(', ')}.
Name only provisions you are sure exist. Offences and proceedings before 1 July 2024 are under the IPC and CrPC; later ones under the BNS and BNSS (and the BSA for evidence); say which applies.

Return JSON: {"case_type":"e.g. Criminal – cheating and forgery, FIR quashing","court":"e.g. High Court of Bombay, Aurangabad Bench","stage":"e.g. FIR registered, chargesheet not yet filed","summary":"two sentences on the case from this side's view","suggestions":[{"title":"short title, e.g. Quashing petition under Section 528 BNSS for FIR 274/2024","document_type":"the kind of document, e.g. Quashing petition","category":"one of the categories above","why":"one sentence: why it fits this case and stage","provision":"governing section or article, or empty"}]}`;
}

const PROMPT_SYSTEM = `You are a senior Indian legal drafting partner. You turn source material into a precise drafting instruction for a drafting assistant. Output JSON only.`;
function instructionPrompt({ material, isFacts, fileName, files, docType, jurisdiction, guidance, roleNote, sourceNote }) {
  const multi = Array.isArray(files) && files.length > 1;
  const intro = multi
    ? `Below is ${isFacts ? 'a list of facts extracted from' : 'the full text of'} ${files.length} files from the same case, in this order:\n${files.map((f, i) => `${i + 1}. ${f.name}${f.label ? ` (${f.label})` : ''}`).join('\n')}\n${isFacts ? 'Each fact starts with [Source: file name].' : 'Each file is wrapped in its own <file> tag.'}`
    : `Below is ${isFacts ? 'a list of facts extracted from' : 'the full text of'} the source document "${fileName || 'document'}".`;
  return `${intro}

<source>
${material}
</source>

Write ONE self-contained drafting instruction that a lawyer would give to a drafting assistant so it can produce the right legal document from this material. The same instruction will be given to several AI drafting tools and their drafts compared, so it must:
- name the document to draft${docType && docType !== 'auto' ? ` (the user wants: ${docType})` : ' (choose the most appropriate one for this material)'};
- state the jurisdiction${jurisdiction ? ` (the user says: ${jurisdiction})` : ''} and governing law;
- list every party with full name, entity type, address and role exactly as in the source;
- list every commercial and legal term found in the source (dates, amounts, term, survival, notice periods, seat and venue of arbitration, etc.);
- state any specific clauses or protections required, and anything that must be left blank;
- not invent facts that are not in the source; where something essential is missing, tell the drafter to insert a placeholder.
${sourceNote ? `- keep the original-language wording for every key allegation, statement and order (quoted exactly in its script, with the English meaning in brackets), and copy names, sections, dates and amounts exactly. Repeat this rule for the drafter:
${sourceNote}
` : ''}${roleNote ? `- be written for the side and document below: tell the drafter whose interests to advance, which reliefs or defences to press, and the court format this side's document needs:
${roleNote}
` : ''}${multi ? `- use all ${files.length} files together. After each fact, cite the file it comes from in square brackets, for example [Source: ${files[0].name}]; if several files support it, cite each;
- where the files contradict each other (dates, names, amounts, sections charged, sequence of events), point it out in the instruction and say which version the drafter should follow, or to flag it for the advocate;
` : ''}${guidance ? `
Extra guidance from the user: ${guidance}
` : ''}
Return JSON: {"instruction":"the full instruction, in plain paragraphs and numbered points","document_type":"short name, e.g. Mutual NDA","jurisdiction":"e.g. India – Maharashtra","parties":["..."],"missing_information":["facts the drafter will have to leave blank"]${multi ? ',"conflicts":["where the files disagree, naming the files"]' : ''}}`;
}

// ---------- provider adapters ----------
// Each adapter returns { text, truncated, continued, usage, note }. When a reply stops at the output limit it is
// continued automatically (up to MAX_CONTINUES times) and the parts are joined.

// Claude: streamed (needed for large max_tokens). Thinking is on for current models and counts against max_tokens.
async function claudeOnce({ key, model, system, messages, maxTokens, fallbacks = true, search = 0, searchTool = 'web_search_20260318' }) {
  const headers = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  const body = { model, max_tokens: maxTokens, system, messages, stream: true };
  if (fallbacks) { headers['anthropic-beta'] = 'server-side-fallback-2026-07-01'; body.fallbacks = 'default'; }
  if (search) body.tools = [{ type: searchTool, name: 'web_search', max_uses: search }];
  const blocks = []; let stop = null, stopDetails = null, usage = {}, streamErr = null, usedModel = model;
  const r = await transport.stream('https://api.anthropic.com/v1/messages', headers, body, (ev, d) => {
    if (d.type === 'message_start') { usage.input = d.message?.usage?.input_tokens; usedModel = d.message?.model || model; }
    else if (d.type === 'content_block_start') blocks[d.index] = { ...d.content_block };
    else if (d.type === 'content_block_delta') {
      const b = blocks[d.index] || (blocks[d.index] = { type: 'text', text: '' }), x = d.delta;
      if (x.type === 'text_delta') b.text = (b.text || '') + x.text;
      else if (x.type === 'thinking_delta') b.thinking = (b.thinking || '') + x.thinking;
      else if (x.type === 'signature_delta') b.signature = (b.signature || '') + x.signature;
    } else if (d.type === 'message_delta') { stop = d.delta?.stop_reason ?? stop; stopDetails = d.delta?.stop_details ?? stopDetails; if (d.usage?.output_tokens != null) usage.output = d.usage.output_tokens; const th = d.usage?.output_tokens_details?.thinking_tokens; if (th != null) usage.thinking = th; const ws = d.usage?.server_tool_use?.web_search_requests; if (ws != null) usage.searches = ws; }
    else if (d.type === 'error') streamErr = d.error?.message || 'stream error';
  });
  if (r.status < 200 || r.status > 299) {
    const msg = (() => { try { return JSON.parse(r.text).error?.message; } catch { return r.text.slice(0, 300); } })();
    if (fallbacks && r.status === 400 && /fallback/i.test(msg || '')) return claudeOnce({ key, model, system, messages, maxTokens, fallbacks: false, search, searchTool });
    if (search && searchTool !== 'web_search_20250305' && r.status === 400 && /web_search|tool/i.test(msg || '')) return claudeOnce({ key, model, system, messages, maxTokens, fallbacks, search, searchTool: 'web_search_20250305' });
    throw new Error(`Claude API ${r.status}: ${msg}`);
  }
  if (streamErr) throw new Error('Claude stream error: ' + streamErr);
  const content = blocks.filter(Boolean);
  if (stop === 'refusal') throw new Error(`Claude declined this request${stopDetails?.category ? ' (' + stopDetails.category + ')' : ''}. Try another Claude model.`);
  return { text: content.filter(b => b.type === 'text').map(b => b.text || '').join(''), content, stop, usage, model: usedModel };
}
async function callClaude({ key, model, system, prompt, maxTokens, search }) {
  const limit = Math.min(maxTokens || OUTPUT_LIMIT.claude, OUTPUT_LIMIT.claude);
  const messages = [{ role: 'user', content: prompt }];
  let text = '', n = 0, out = 0, inp, calls, think = null, r, usedModel = model, searches = 0;
  for (;;) {
    r = await claudeOnce({ key, model, system, messages, maxTokens: limit, search });
    searches += r.usage.searches || 0;
    text += r.text; out += r.usage.output || 0; if (r.usage.thinking != null) think = (think || 0) + r.usage.thinking; inp = (inp || 0) + (r.usage.input || 0); calls = (calls || 0) + 1; usedModel = r.model;
    if (r.stop === 'pause_turn' && n < MAX_CONTINUES) { n++; messages.push({ role: 'assistant', content: r.content }); continue; }
    if (r.stop !== 'max_tokens' || n >= MAX_CONTINUES) break;
    n++;
    // Pass the assistant turn back unchanged (thinking blocks included), then ask it to carry on.
    messages.push({ role: 'assistant', content: r.content.length ? r.content : [{ type: 'text', text: r.text || ' ' }] }, { role: 'user', content: CONTINUE_PROMPT });
  }
  return { text, truncated: r.stop === 'max_tokens', continued: n, usage: { input: inp, output: out, thinking: think, calls, ...(search ? { searches } : {}) }, servedBy: usedModel };
}

// GPT: Responses API. Reasoning tokens count against max_output_tokens. Continues with previous_response_id.
async function callGPT({ key, model, system, prompt, json, maxTokens, search }) {
  let limit = Math.min(maxTokens || OUTPUT_LIMIT.gpt, OUTPUT_LIMIT.gpt);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  let text = '', n = 0, out = 0, inp, calls, think = null, d, prev = null, note = '', searches = 0;
  for (;;) {
    const body = { model, instructions: system, input: prev ? CONTINUE_PROMPT : prompt, max_output_tokens: limit };
    if (prev) body.previous_response_id = prev;
    if (json && !prev && !search) body.text = { format: { type: 'json_object' } };
    if (search) body.tools = [{ type: 'web_search' }];
    let r = await transport.post('https://api.openai.com/v1/responses', headers, body);
    if (r.status === 400 && /max_output_tokens|maximum|too large|exceeds/i.test(r.text) && limit > 32000) {
      limit = 32000; note = 'Output limit lowered to 32,000 for this model.'; body.max_output_tokens = limit;
      r = await transport.post('https://api.openai.com/v1/responses', headers, body);
    }
    d = await readJson(r, 'OpenAI');
    searches += (d.output || []).filter(o => o.type === 'web_search_call').length;
    let part = d.output_text || '';
    if (!part) for (const item of d.output || []) for (const c of item.content || []) if (c.type === 'output_text') part += c.text;
    text += part; out += d.usage?.output_tokens || 0; { const th = d.usage?.output_tokens_details?.reasoning_tokens; if (th != null) think = (think || 0) + th; } inp = (inp || 0) + (d.usage?.input_tokens || 0); calls = (calls || 0) + 1;
    const cut = d.status === 'incomplete' && d.incomplete_details?.reason === 'max_output_tokens';
    if (!cut || n >= MAX_CONTINUES || !d.id) break;
    n++; prev = d.id;
  }
  if (d.status === 'incomplete' && d.incomplete_details?.reason === 'content_filter') throw new Error('OpenAI stopped this reply (content filter).');
  return { text, truncated: d.status === 'incomplete', continued: n, usage: { input: inp, output: out, thinking: think, calls, ...(search ? { searches } : {}) }, note };
}

// Gemini: thinking tokens count against maxOutputTokens. Continues by replaying the conversation.
async function callGemini({ key, model, system, prompt, json, maxTokens, search }) {
  const limit = Math.min(maxTokens || OUTPUT_LIMIT.gemini, OUTPUT_LIMIT.gemini);
  const contents = [{ role: 'user', parts: [{ text: prompt }] }];
  let text = '', n = 0, out = 0, inp, calls, think = null, finish, searches = 0;
  for (;;) {
    const body = { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { maxOutputTokens: limit } };
    if (json && !n && !search) body.generationConfig.responseMimeType = 'application/json';
    if (search) body.tools = [{ google_search: {} }];
    const r = await transport.post(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { 'content-type': 'application/json', 'x-goog-api-key': key }, body);
    const d = await readJson(r, 'Gemini');
    const cand = d.candidates?.[0]; finish = cand?.finishReason;
    searches += cand?.groundingMetadata?.webSearchQueries?.length || 0;
    const parts = cand?.content?.parts || [];
    const part = parts.filter(p => !p.thought).map(p => p.text || '').join('');
    if (!part && !text) throw new Error('Gemini returned no text (reason: ' + (finish || d.promptFeedback?.blockReason || 'unknown') + ')' + (finish === 'MAX_TOKENS' ? '. All output went into thinking; try a Pro model or shorter instruction.' : ''));
    text += part; out += (d.usageMetadata?.candidatesTokenCount || 0) + (d.usageMetadata?.thoughtsTokenCount || 0); think = (think || 0) + (d.usageMetadata?.thoughtsTokenCount || 0); inp = (inp || 0) + (d.usageMetadata?.promptTokenCount || 0); calls = (calls || 0) + 1;
    if (finish !== 'MAX_TOKENS' || n >= MAX_CONTINUES) break;
    n++;
    contents.push({ role: 'model', parts: parts.length ? parts : [{ text: part }] }, { role: 'user', parts: [{ text: CONTINUE_PROMPT }] });
  }
  if (finish === 'SAFETY' || finish === 'RECITATION') throw new Error(`Gemini stopped this reply (${finish}).`);
  return { text, truncated: finish === 'MAX_TOKENS', continued: n, usage: { input: inp, output: out, thinking: think, calls, ...(search ? { searches } : {}) } };
}

const PROVIDERS = { claude: callClaude, gpt: callGPT, gemini: callGemini };

async function readJson(r, name) {
  const raw = r.text;
  let d; try { d = JSON.parse(raw); } catch { d = null; }
  if (r.status < 200 || r.status > 299) throw new Error(`${name} API ${r.status}: ${d?.error?.message || raw.slice(0, 300)}`);
  return d;
}

function resolve(provider, cfg = {}) {
  const key = (cfg.keys && cfg.keys[provider]) || ENV_KEYS[provider];
  if (!key) throw new Error(`No API key for ${provider}. Add it in Settings or .env.`);
  const model = (cfg.models && cfg.models[provider]) || DEFAULT_MODELS[provider];
  return { key, model: RETIRED[model] || model };
}

// ---------- judge ----------
const DEFAULT_RUBRIC = [
  { id: 'accuracy', name: 'Legal accuracy', weight: 18, guide: 'Right laws for the jurisdiction (e.g. Indian Contract Act 1872, DPDP Act 2023, Arbitration and Conciliation Act 1996, Specific Relief Act 1963), applied correctly; no statement that is wrong in law.' },
  { id: 'completeness', name: 'Completeness', weight: 12, guide: 'Every requirement in the instruction is covered, plus the standard clauses for this document type (e.g. definitions, exclusions, term, survival, return/destruction, notices, severability, entire agreement, counterparts).' },
  { id: 'structure', name: 'Structure & format', weight: 8, guide: 'Logical clause order, consistent numbering, defined terms used the same way throughout, recitals and a proper execution block.' },
  { id: 'citations', name: 'Citations & authorities', weight: 10, guide: 'Act names and section numbers are real and correct; no made-up case law or provisions. Penalise heavily any fabricated or wrong citation.' },
  { id: 'enforceability', name: 'Enforceability & risk', weight: 10, guide: 'Clauses would hold up in court in the jurisdiction; valid dispute clause (seat, venue, number of arbitrators); no void or one-sided terms (e.g. overbroad non-compete hit by Section 27, Indian Contract Act).' },
  { id: 'clarity', name: 'Clarity & precision', weight: 6, guide: 'Plain, unambiguous wording, no internal contradictions, "shall" and "may" used correctly.' },
  { id: 'adherence', name: 'Prompt adherence', weight: 10, guide: 'Party names, cities, term, survival period, seat of arbitration and every other specific fact are exactly as given in the instruction. Penalise heavily any changed or ignored fact.' },
  { id: 'indian_practice', name: 'Indian practice', weight: 6, guide: 'Stamp duty note for the relevant states, company seal where applicable, authorised signatory and witness lines. If the jurisdiction is clearly not India, score local execution formalities instead.' },
  { id: 'data_protection', name: 'Data protection', weight: 6, guide: 'DPDP Act 2023 handling where personal data may be shared: consent, purpose limitation, breach notification, erasure. If the document genuinely involves no personal data, score how sensibly it handles that (a brief appropriate clause or a justified omission can score high).' },
  { id: 'balance', name: 'Balance & mutuality', weight: 5, guide: 'Obligations are genuinely reciprocal where the instruction asks for mutual terms; not tilted towards one party without reason.' },
  { id: 'usability', name: 'Usability', weight: 5, guide: 'Clear placeholders for blanks, no leftover drafting notes, AI commentary or markdown symbols; ready to send to a client.' },
  { id: 'efficiency', name: 'Length & efficiency', weight: 4, guide: 'Thorough without padding or repetition. A longer draft is not better by itself.' },
];

function judgePrompt({ prompt, jurisdiction, drafts, rubric, languageNote, roleNote, sourceNote, sources, citeBlocks }) {
  const crit = rubric.map(c => `- "${c.id}" (${c.name}, weight ${c.weight}%): ${c.guide}`).join('\n');
  const docs = drafts.map(d => `<draft label="${d.label}">\n${d.text}\n</draft>`).join('\n\n');
  return `You are an impartial senior legal reviewer grading drafts written for the same drafting instruction. The drafts are anonymised; judge only their content. Length is not a virtue by itself.

<instruction>
${prompt}
</instruction>
<jurisdiction>${jurisdiction || 'Not specified – judge against the jurisdiction the instruction implies.'}</jurisdiction>
${sources ? `<original_case_files>
${sources}
</original_case_files>
Check every name, date, amount, section number and fact in each draft against these original case files${sourceNote ? ', reading the Indian-language files in their own language' : ''}. A fact that is mistranslated, paraphrased so that its meaning changes, or altered (a name spelled differently, a wrong date, amount or section, a statement attributed to the wrong person) is an error: mark it down under Legal accuracy and Prompt adherence and list it under weaknesses with the correct original wording.
` : ''}${sourceNote ? `<source_language_rule>
${sourceNote}
</source_language_rule>
A draft that breaks this rule (paraphrases names, numbers or quoted words, or relies on its own loose translation) loses marks under Prompt adherence.
` : ''}${roleNote ? `<side_and_document>
${roleNote}
</side_and_document>
Judge every draft from the point of view of the advocate for that side: does it use the right form of document and procedure for that side, press the strongest facts, grounds and reliefs (or defences) available to it, protect its interests, and avoid admissions or statements that would hurt it? A neutral or wrong-side draft loses marks under prompt adherence, enforceability and usability. For an adversarial court document, score "Balance & mutuality" on whether it is fair and credible to the court while still advancing this side, not on neutrality.
` : ''}${languageNote ? `<output_language>
Every draft had to follow this language rule:
${languageNote}
</output_language>
Judge each draft in that language: assess the law, legal terminology and statute names as written in it, as an advocate fluent in that language would. A draft in the wrong language or script, left partly in English when it should not be, or using literal machine-translated or invented legal terms loses marks under prompt adherence, clarity and usability. A wrong or invented translated name of an Act counts as a citation error. Write your strengths, weaknesses, verdict and summary in English.
` : ''}${citeBlocks ? `<citation_check>
An automatic citation check was run on each draft before you. Section numbers were checked against each Act's numbering, known repeals and the old/new criminal codes (IPC/BNS, CrPC/BNSS, Evidence Act/BSA); cases were checked by a separate model${citeBlocks.searched ? ' with web search' : ' without web search, so treat its case findings as a strong hint, not proof'}.
${citeBlocks.text}
</citation_check>
Use this when scoring "Citations & authorities": a draft with a case marked likely fabricated, or a section that does not exist or was repealed, should score no more than 4 on that criterion unless you are sure the check is wrong (say so in citation_issues). An old/new code point is a weakness only where the draft relies on the wrong code without explaining it. Do not reward a draft simply for citing fewer authorities.
` : ''}
Score every draft on each criterion from 1 (very poor) to 10 (excellent):
${crit}

${docs}

A draft that misses or changes something the instruction required should lose to a shorter draft that covers everything.

Return ONLY valid JSON, no markdown, in exactly this shape:
{"drafts":[{"label":"A","scores":{${rubric.map(c => `"${c.id}":0`).join(',')}},"strengths":["..."],"weaknesses":["..."],"missing_clauses":["..."],"citation_issues":["..."],"verdict":"one sentence"}],"ranking":["A","B"],"summary":"2-3 sentences comparing the drafts"}`;
}

function parseJudge(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e < 0) throw new Error('Judge did not return JSON');
  return JSON.parse(text.slice(s, e + 1));
}

async function runJudging({ prompt, jurisdiction, entries, judges, rubric, cfg, languageNote, roleNote, sourceNote, sources, citeCheck }) {
  rubric = rubric?.length ? rubric : DEFAULT_RUBRIC;
  // Blind: shuffle and relabel so the judge cannot tell which draft is Jurinex.
  const shuffled = entries.map(e => ({ ...e })).sort(() => Math.random() - 0.5);
  shuffled.forEach((e, i) => (e.label = String.fromCharCode(65 + i)));
  let citeBlocks = null;
  if (citeCheck?.bySource) {
    const lines = shuffled.map(e => { const c = citeCheck.bySource[e.source]; return c ? `Draft ${e.label}: ${citeSummaryLine(c)}` : null; }).filter(Boolean);
    if (lines.length) citeBlocks = { searched: !!citeCheck.searched, text: lines.join('\n') };
  }
  const userPrompt = judgePrompt({ prompt, jurisdiction, drafts: shuffled, rubric, languageNote, roleNote, sourceNote, sources, citeBlocks });
  const verdicts = await Promise.all(judges.map(async j => {
    try {
      const { key, model } = resolve(j, cfg);
      const { text, usage } = await PROVIDERS[j]({ key, model, system: 'You are a strict, fair legal drafting examiner. Output JSON only.', prompt: userPrompt, json: true, maxTokens: 0 });
      return { judge: j, model, usage, result: parseJudge(text) };
    } catch (err) { return { judge: j, error: String(err.message || err) }; }
  }));
  const ok = verdicts.filter(v => v.result);
  if (!ok.length) throw new Error('All judges failed: ' + verdicts.map(v => v.error).join(' | '));
  const totW = rubric.reduce((a, c) => a + Number(c.weight), 0) || 1;
  const results = shuffled.map(e => {
    const perJudge = ok.map(v => {
      const d = (v.result.drafts || []).find(x => x.label === e.label) || {};
      const scores = {};
      for (const c of rubric) scores[c.id] = clamp(Number(d.scores?.[c.id]));
      const total = rubric.reduce((a, c) => a + scores[c.id] * c.weight, 0) / totW * 10;
      return { judge: v.judge, model: v.model, scores, total, strengths: d.strengths || [], weaknesses: d.weaknesses || [], missing: d.missing_clauses || [], citationIssues: d.citation_issues || [], verdict: d.verdict || '' };
    });
    const avg = {};
    for (const c of rubric) avg[c.id] = mean(perJudge.map(p => p.scores[c.id]));
    return { source: e.source, label: e.label, model: e.model, scores: avg, total: mean(perJudge.map(p => p.total)), perJudge };
  }).sort((a, b) => b.total - a.total);
  results.forEach((r, i) => (r.rank = i + 1));
  return { rubric, results, judges: verdicts.map(v => ({ judge: v.judge, model: v.model, usage: v.usage, error: v.error, summary: v.result?.summary, ranking: v.result?.ranking })), labels: Object.fromEntries(shuffled.map(e => [e.label, e.source])) };
}
const clamp = n => (Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : 0);
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// ---------- citation check ----------
function citeSummaryLine(c) {
  const bad = c.items.filter(i => i.status === 'invalid' || i.status === 'likely_fabricated');
  const chk = c.items.filter(i => i.status === 'check' || i.status === 'unverified');
  const s = `${c.items.filter(i => i.type === 'statute').length} sections, ${c.items.filter(i => i.type === 'case').length} cases cited.`;
  const fmtI = i => `${i.cite} (${i.status.replace('_', ' ')}${i.note ? ': ' + i.note : ''})`;
  return s + (bad.length ? ' Problems: ' + bad.slice(0, 12).map(fmtI).join('; ') + '.' : ' No invalid or fabricated citations found.') + (chk.length ? ' To check: ' + chk.slice(0, 10).map(fmtI).join('; ') + '.' : '');
}
async function runCiteCheck({ entries = [], instruction = '', cfg, provider = 'gemini', search = true }) {
  const t0 = Date.now();
  const bySource = {}; let era = null;
  for (const e of entries) { const r = cites.extract(e.text, instruction); era = r.era; bySource[e.source] = { items: r.items }; }
  // One verifier call for all distinct cases across the drafts.
  const uniq = new Map();
  for (const s in bySource) for (const it of bySource[s].items) if (it.type === 'case') { const k = it.cite.toLowerCase().replace(/\s+/g, ' '); if (!uniq.has(k)) uniq.set(k, { cite: it.cite, context: it.context }); }
  const cases = [...uniq.values()].slice(0, 60);
  let verifier = null, usage = null, error = null;
  if (cases.length && provider !== 'none') {
    try {
      const { key, model } = resolve(provider, cfg);
      const out = await PROVIDERS[provider]({ key, model, system: cites.VERIFY_SYSTEM, prompt: cites.verifyPrompt(cases, search), json: true, maxTokens: 32000, search: search ? Math.min(40, cases.length * 2) : 0 });
      usage = out.usage; verifier = { provider, model, searched: !!search };
      const res = parseJudge(out.text).results || [];
      res.forEach(r => { const c = cases[(r.n || 0) - 1]; if (c) c.result = r; });
    } catch (err) { error = String(err.message || err); }
  }
  for (const s in bySource) for (const it of bySource[s].items) if (it.type === 'case') {
    const c = uniq.get(it.cite.toLowerCase().replace(/\s+/g, ' '))?.result;
    if (c) { it.status = ['verified', 'unverified', 'likely_fabricated'].includes(c.status) ? c.status : 'unverified'; it.correct = c.correct_citation || ''; it.supports = c.supports_point || 'unknown'; it.note = c.note || ''; }
    else { it.status = 'unchecked'; it.note = error ? 'Not checked: ' + error.slice(0, 120) : (cases.length > 60 ? 'Not checked (over 60 cases).' : 'Not checked.'); }
  }
  for (const s in bySource) {
    const it = bySource[s].items, n = st => it.filter(i => i.status === st).length;
    bySource[s].counts = { statutes: it.filter(i => i.type === 'statute').length, cases: it.filter(i => i.type === 'case').length, ok: n('ok'), check: n('check'), invalid: n('invalid'), verified: n('verified'), unverified: n('unverified'), fabricated: n('likely_fabricated'), unchecked: n('unchecked') };
  }
  return { bySource, era, verifier, usage, searchPrice: verifier ? SEARCH_PRICE[provider] : null, error, cases: cases.length, searched: !!(verifier && search), ms: Date.now() - t0 };
}

// ---------- HTTP ----------
const routes = {
  'GET /api/config': async () => ({ categories: CATEGORIES, context: CONTEXT, defaultContext: DEFAULT_CONTEXT, prices: PRICES, searchPrice: SEARCH_PRICE, pricesChecked: PRICES_CHECKED, usdInr: USD_INR, draftSystemTokens: Math.ceil(DRAFT_SYSTEM.length / 4), models: DEFAULT_MODELS, catalog: MODEL_CATALOG, retired: RETIRED, envKeys: Object.fromEntries(Object.entries(ENV_KEYS).map(([k, v]) => [k, !!v])), rubric: DEFAULT_RUBRIC }),
  'POST /api/generate': async b => {
    const { key, model } = resolve(b.provider, b.cfg);
    const t0 = Date.now();
    let prompt = (b.jurisdiction ? `Jurisdiction: ${b.jurisdiction}\n\n` : '') + (b.roleNote ? `${String(b.roleNote).trim()}\n\n` : '') + b.prompt;
    const q = v => String(v || '').replace(/["<>]/g, '');
    if (Array.isArray(b.references) && b.references.length) {
      const n = b.references.length;
      prompt += '\n\n' + b.references.map((f, i) => `<case_file index="${i + 1}" of="${n}" name="${q(f.name)}"${f.label ? ` type="${q(f.label)}"` : ''}>\n${f.text}\n</case_file>`).join('\n\n')
        + `\n${n > 1 ? `Use these ${n} case files together as the factual source for the draft. Where they disagree, follow the instruction or flag the difference for the advocate.` : 'Use the case file as the factual source for the draft.'}`;
    } else if (b.reference) prompt += `\n\n<reference_document name="${q(b.referenceName || 'source')}">\n${b.reference}\n</reference_document>\nUse the reference document as the factual source for the draft.`;
    if (b.sourceNote) prompt += `\n\n${String(b.sourceNote).trim()}`;
    if (b.languageNote) prompt += `\n\n${String(b.languageNote).trim()}`;
    const out = await PROVIDERS[b.provider]({ key, model, system: b.system || DRAFT_SYSTEM, prompt, maxTokens: Number(b.maxTokens) || 0 });
    return { ...out, model, ms: Date.now() - t0 };
  },
  'POST /api/judge': async b => runJudging(b),
  'POST /api/cites': async b => runCiteCheck(b),
  'POST /api/export': async b => {
    if (!String(b.text || '').trim()) throw new Error('This draft is empty.');
    const base = String(b.filename || 'draft').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-').slice(0, 80) || 'draft';
    if (b.format === 'html') return { __file: Buffer.from(exporter.buildHtml(b.text, b.title, b.options), 'utf8'), type: 'text/html; charset=utf-8' };
    return { __file: exporter.buildDocx(b.text, b.title, b.options), type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: base + '.docx' };
  },
  'POST /api/models': async b => {
    const { key } = resolve(b.provider, b.cfg);
    return { models: await MODEL_LISTS[b.provider](key) };
  },
  'POST /api/extract': async b => {
    const { key, model } = resolve(b.provider, b.cfg);
    const { text, usage } = await PROVIDERS[b.provider]({ key, model, system: EXTRACT_SYSTEM, prompt: extractPrompt(b), json: true, maxTokens: 32000 });
    return { ...parseJudge(text), _usage: usage, _model: model };
  },
  'POST /api/suggest': async b => {
    const { key, model } = resolve(b.provider, b.cfg);
    const t0 = Date.now();
    const { text, usage } = await PROVIDERS[b.provider]({ key, model, system: SUGGEST_SYSTEM, prompt: suggestPrompt(b), json: true, maxTokens: 16000 });
    const r = parseJudge(text);
    r.suggestions = (r.suggestions || []).filter(x => x && x.title).map(x => ({ ...x, category: CATEGORIES.find(c => c.toLowerCase() === String(x.category || '').toLowerCase()) || 'Drafting' }));
    return { ...r, model, usage, ms: Date.now() - t0 };
  },
  'POST /api/prompt': async b => {
    const { key, model } = resolve(b.provider, b.cfg);
    const t0 = Date.now();
    const { text, usage } = await PROVIDERS[b.provider]({ key, model, system: PROMPT_SYSTEM, prompt: instructionPrompt(b), json: true, maxTokens: 32000 });
    return { ...parseJudge(text), model, usage, ms: Date.now() - t0 };
  },
  'POST /api/runs': async b => {
    fs.mkdirSync(RUNS_DIR, { recursive: true });
    const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
    const { cfg, ...safe } = b; // never persist keys
    fs.writeFileSync(path.join(RUNS_DIR, id + '.json'), JSON.stringify({ id, ...safe }, null, 2));
    return { id };
  },
  'GET /api/runs': async () => {
    if (!fs.existsSync(RUNS_DIR)) return [];
    return fs.readdirSync(RUNS_DIR).filter(f => f.endsWith('.json')).sort().reverse().map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(RUNS_DIR, f), 'utf8')); } catch { return null; }
    }).filter(Boolean);
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      let body = {};
      if (req.method === 'POST') { const parts = []; for await (const c of req) parts.push(c); const raw = Buffer.concat(parts).toString('utf8'); body = raw ? JSON.parse(raw) : {}; }
      const out = await handler(body);
      if (out && out.__file) {
        const h = { 'content-type': out.type, 'content-length': out.__file.length };
        if (out.name) h['content-disposition'] = `attachment; filename="${out.name}"`;
        res.writeHead(200, h); return res.end(out.__file);
      }
      return send(res, 200, out);
    } catch (err) { return send(res, 500, { error: String(err.message || err) }); }
  }
  const file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8' };
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });   // always pick up new versions after an update
  fs.createReadStream(file).pipe(res);
});
// On Cloud Run (K_SERVICE is set) or when HOST is given, listen on that address; otherwise this computer only.
const HOST = process.env.HOST || (process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1');
if (require.main === module) server.listen(PORT, HOST, () => console.log(`Jurinex Test Lab running at http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`));

function send(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }

module.exports = { server, transport, extractPrompt, instructionPrompt, runJudging, runCiteCheck, judgePrompt, parseJudge, DEFAULT_RUBRIC, PROVIDERS };
