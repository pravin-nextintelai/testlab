# Jurinex Drafting Test Lab

Compare Jurinex's legal drafts with Claude, GPT and Gemini on the same instruction, scored blind by LLM judges against a legal drafting rubric.

## Run it
1. Install Node.js 18 or newer. There are no npm packages to install.
2. `cp .env.example .env` and add your API keys, or paste them later in the app's Settings.
3. `node server.js` and open http://localhost:5177

## How a test works
1. **Source document (optional).** Drop a PDF, Word (.docx) or text file. The text is read on your computer (no upload to any website). Long documents are split into overlapping parts of about 24,000 characters; anything over 100,000 characters is read part by part and the facts are merged.
2. **Drafting instruction.** Pick the document type (or Auto-detect), jurisdiction and which model writes the instruction, then press **Generate instruction from document**. Edit the result, then use **Copy for Jurinex** and paste it into Jurinex. Missing facts are listed so every tool leaves the same blanks.
3. **Drafts.** Paste Jurinex's draft. Choose a model for Claude, GPT and Gemini from the dropdowns (untick any you want to skip) and press **Generate drafts**.
4. **Scorecard.** Tick the judges and press **Score drafts**. Drafts are shuffled and relabelled A–D so judges can't tell which is Jurinex. You get the ranking, a 12-criterion score table, "Where Jurinex should improve", and each judge's notes. Every run is saved to `runs/` (keys never saved) and listed under History.

## Cost calculator (₹)
- **Before generating:** Step 3 shows an estimated rupee range for each model and the total, based on the instruction length and the expected draft length you type in (default 4,000 words). The high end allows for heavy "thinking", which is billed as output. Step 4 shows an estimate for judging.
- **After generating:** each draft shows what it actually cost, worked out from the input, output and thinking tokens the API reports. Step 2 shows the cost of writing the instruction (all parts, for long documents). The scorecard shows the cost of the whole run (instruction + drafts + judging), each draft's cost and points per rupee. History lists every run's cost.
- **Cost split:** every cost is split into **input** (what is sent: instruction, document, system prompt), **output** (the visible text written) and **thinking** (hidden reasoning, billed at the output rate). Draft cards, the instruction step, the scorecard table (per step and total), History and the CSV all show the split. OpenAI and Gemini report thinking tokens separately; where Claude does not report them, they are counted inside output and marked "in output".
- **Prices:** Settings has the US$ price per 1 million tokens for each model, the rupee rate (default ₹92.90 per US$, early Dec 2026) and an optional Jurinex cost per draft for comparison. Prices change; update them from each provider's pricing page. Default list prices, checked 7 Dec 2026:

| Model | Input $/1M | Output $/1M | Source |
|---|---|---|---|
| claude-opus-5-5 | 4 | 20 | Anthropic list price |
| claude-sonnet-5-5 | 2 | 10 | Anthropic list price |
| claude-haiku-5-5 | 0.10 (0.50 over 100K input) | 0.50 (2.50) | Anthropic list price |
| claude-fable-5-2 | 8 | 40 | Anthropic list price |
| gpt-6.2-astra | 8 | 40 | OpenAI pricing page |
| gpt-6.2-sol | 2 | 10 | OpenAI pricing page |
| gpt-6-luna | 0.10 | 0.50 | third-party listing, not confirmed |
| gemini-4-carbon | 4 | 20 | third-party listing (new rate from 1 Dec 2026), not confirmed |
| gemini-3.8-flash | 0.75 | 3.75 | third-party listing; introductory rate said to double on 1 Jan 2027 |
| gemini-3.1-pro-preview | 2 (4 over 200K) | 12 (18) | Google pricing page |

Costs are estimates from list prices: they ignore taxes (GST), discounts, free tiers and cached-input pricing, so check your provider invoices.

## Court-ready download
Every draft column has a **Download** button. It formats the draft for filing: A4, Times New Roman (12, 13 or 14 pt), 1.15 / 1.5 / double spacing, a wider left margin for binding, a centred bold cause title and headings, numbered paragraphs with hanging indents, tables with borders, "Page X of Y" page numbers, and an optional place, date and advocate signature block (your details are remembered).
- **Word (.docx):** downloads straight to your Downloads folder. Open it in Word to make final edits.
- **PDF (print view):** opens a formatted page in a new tab with the print dialog. Choose **Save as PDF**, set Margins to **Default** and untick **Headers and footers**. If nothing opens, allow pop-ups for localhost.
Check court-specific rules (for example, paper size or font size at a particular High Court) before filing.

## Citation check, gap report and PDF report (v4.0)

**Citation check (Step 4).** "Check citations before judging" is on by default. Before the judges score, the lab:
- pulls every section, Order/Rule and Article out of each draft (English and Devanagari forms, e.g. "धारा 420 भा.द.सं.");
- checks each section exists in its Act (IPC, BNS, CrPC, BNSS, Evidence Act, BSA, CPC, Contract Act, Specific Relief, Arbitration, NI Act, DPDP, Companies Act 2013, IT Act and others), flags repealed or struck-down sections (Contract Act 76–123, IPC 497, IT Act 66A, IPC 124A in abeyance);
- flags old/new code mix-ups using the dates in the instruction: events after 1 July 2024 citing the IPC (with the BNS equivalent where known), events before it citing the BNS, and CrPC citations for new proceedings;
- sends every distinct case citation, once, to a verifier model (Gemini with Google Search by default; Claude or GPT with web search; or no search), which marks it verified, unverified or likely fabricated and gives the correct citation where it knows it.
The section checks run free on your computer. The case check costs a little (₹ estimate shown next to the switch; web searches cost about $10 per 1,000 for Claude and GPT, $14 per 1,000 for Gemini after 5,000 free a month). The results appear as a table per draft, go to the judges (a fabricated case or wrong section caps "Citations & authorities" at 4 unless the judge is sure the check is wrong), and show as "Checking citations" in the cost table.
Limits: the section check confirms a section number exists, not that it is the right section for the point. The verifier model can be wrong, especially without web search. Treat red marks as "check this", not as proof.

**Gap report (History tab).** Across all saved runs (or only the runs you tick): per criterion, Jurinex's average against the best other model, how often it is behind and who beats it; the same grouped by draft type, role or language; the clauses, weaknesses and citation issues judges raise most often for Jurinex, with counts and example runs; and citation-check totals. "Download CSV" exports it; "PDF report" prints it.

**PDF report.** "Download PDF report" under a scorecard, or "PDF report" in History for the ticked runs (all runs if none are ticked). It opens a branded Jurinex / Tuebiluf A4 report and the print window: choose Save as PDF. One run: scorecard, ranking, criterion table, key gaps, citation summary, cost and judge summaries. Several runs: a summary and the gap report first, then one page per run.

## Case files in Indian languages (v3.9)
- Every file shows its detected language and script, for example "Marathi (Devanagari) 97% · English 3%". A "?" means the language guess is unsure (Hindi and Marathi share a script).
- **Kruti Dev** text (common in court and police documents typed in Hindi or Marathi) shows up as Latin gibberish such as "vkSj gS". The lab spots it and converts it to Unicode, line by line, leaving English lines alone. Check names and conjuncts after conversion.
- **Shree-Lipi, DV-TTSurekh and other custom fonts** cannot be converted reliably. Those files are flagged "needs OCR" and left out unless you click **Use anyway**.
- **Scrambled PDF text** (vowel signs out of order, split off, or a misplaced reph, from PDFs with a broken font map) is repaired where the pattern is clear; if too much is still wrong, the file is flagged "needs OCR".
- Step 2 shows **Case files in Indian languages** when such files are loaded: *Quote original + translation* (default) or *Translate; keep names and numbers exact*. The rule is added for every model, Copy for Jurinex, the instruction writer (including the per-part fact extraction) and the judges. Names, FIR and case numbers, sections, dates and amounts are never to be paraphrased.
- **Judges check drafts against the original files** (on by default when Indian-language files are loaded): the judges get the original text (up to about 60,000 characters, the start of each file) and mark down mistranslated or altered facts. This adds input cost to judging.
- The file summary shows tokens and ₹ by script. Indian scripts take about 2 to 3 times more tokens than the same text in English.
- Scanned PDFs and images still need OCR outside the lab for now.

## Role and suggested drafts (v3.7)
At the top of Step 2, choose **Acting for**: Petitioner (plaintiff, applicant, complainant, appellant), Respondent (defendant, accused) or Intervenor (third-party applicant), or No side.
- **Suggested drafts** shows a starter list for that side straight away (for example a quashing petition under Section 528 BNSS, anticipatory or regular bail, writ petition, affidavit of verification, synopsis and list of dates, grounds, written submissions, hearing note, rejoinder; a reply, counter-affidavit, written statement or objections for a respondent; an intervention application for an intervenor).
- **Suggest from case files** asks the "Instruction written by" model to read the case files (the first part of each file) and suggest 8–12 drafts that fit this case, court and stage. It also names the case type, court and stage. Starter items fill any category the model did not cover.
- All suggestions show in one list. Category filter chips (Summarisation, Drafting, Citation, Prelitigation, Court Ready Documents, Grounds, Detailed Summary, Concise Summary) are hidden for now; set `SHOW_CATEGORY_CHIPS = true` in public/app.js to bring them back.
- **Document to draft is dynamic (v3.8):** it lists the same drafts as the suggestion list, for the chosen side. When case files are loaded, the lab analyses them automatically once per set of files and side (one call to the "Instruction written by" model, shown as "Suggesting drafts" in the cost table) and the dropdown switches to drafts that fit the detected case type, court and stage. It keeps **Auto-detect** and **Other (type your own)**. Choosing in the dropdown or the list selects the same draft; the dropdown only selects, the list also builds the instruction. Without files, it shows the starter list for the side.
- Click a suggestion: with case files it generates the drafting instruction for that document and side; without files it adds a template to fill in.
- The side and document go to every model, to **Copy for Jurinex** (at the top of the text), and to the judges, who score from that side's point of view. History shows the role and draft for each run. The suggestion call is a separate line in the cost table.
- Starter section numbers are a guide; the instruction and drafts must still be checked by the advocate.

## Several case files (v3.6)
Step 1 takes many files for one case at once (FIR, chargesheet, orders, petitions, agreements, notices, exhibits): drop them together or pick several in the file dialog, and add more later. Up to 40 files and 250 MB per case, 50 MB per file.
- Each file gets a **document type** (guessed from the file name, change it in the dropdown), and can be moved up or down (arrow buttons or drag) or removed. The order is the order the models read them in.
- The summary shows total size, words, tokens, chunks and the ₹ cost of reading the files to write the instruction.
- **Generate instruction** reads every file. Large bundles are read in parts, file by file, so every fact keeps its file name. The instruction cites the source of each fact as [Source: file name] and lists where the files disagree (for example different dates in the FIR and the chargesheet) under **Where the files disagree**.
- **Also send the full text of all case files** sends every file to the drafting models, each wrapped in its own labelled block, and to Jurinex through Copy for Jurinex with `===== FILE 1 of 3: … =====` separators.
- A warning appears when the files use 60% or more of a drafting model's context window, and a red one when they would not fit (context sizes are in server.js `CONTEXT`; unknown models assume 200,000 tokens, change with `DEFAULT_CONTEXT` in .env).
- The file list is kept in the browser (IndexedDB) between visits, and every run in History records which files it used (hover the Document column).

## Indian-language drafts (v3.5)
In Step 2 pick **Output language of the draft**: English or any of the 22 languages of the Eighth Schedule (Hindi, Bengali, Marathi, Telugu, Tamil, Gujarati, Urdu, Kannada, Malayalam, Odia, Punjabi, Assamese, Maithili, Sanskrit, Nepali, Konkani, Sindhi, Kashmiri, Dogri, Manipuri, Bodo, Santali). Sindhi can also be Devanagari and Manipuri can be Bengali script. **Language mode** can be *Only this language* or *Bilingual: English + this language* (English paragraph first, translation directly below, same numbering, English prevails).
- The same language rule is added to the instruction for every model, to **Copy for Jurinex**, and to the judges. Open "Language rule added…" under the dropdown to read it.
- The rule asks for the formal court register, the official translated name of each Act with the English title in brackets (or the English name if unsure, never an invented one), exact names, dates and amounts, and digits 0-9.
- Judges grade each draft in that language (terms, statute names, wrong language or script lose marks) but write their comments in English.
- Word download: Indic text uses Nirmala UI (on every Windows 10/11 PC); Urdu, Sindhi and Kashmiri pages are right-to-left with the binding margin on the right. PDF print view loads Noto fonts from Google Fonts (Noto Nastaliq Urdu for Urdu and Kashmiri) and falls back to Nirmala UI when offline.
- Cost estimates use about 2-5 tokens per word for Indic languages instead of 1.4 for English, so the same draft costs roughly 2-3x more.

**Honest limits.** Hindi, Bengali, Marathi, Tamil, Telugu, Gujarati, Kannada, Malayalam, Punjabi and Urdu are written well by current top models. Odia, Assamese, Maithili, Sanskrit, Nepali and Konkani are weaker. Sindhi, Kashmiri, Dogri, Manipuri, Bodo and Santali are low-resource: expect literal legal terms, invented statute translations and sometimes the wrong script. Judges reading those languages are also less reliable, so treat scores as indicative and have a native-speaking advocate check. Official translated Act names exist mainly in Hindi (and some state languages); for others the English name is safer. The signature block labels (Place, Date, Advocate) stay in English. Word on a PC without Nirmala UI or the Urdu font will substitute another font.

## Models
The dropdowns start with a short list per provider. In **Settings** you can edit each list (one model ID per line) or press **Load live list** to fetch every model your API key can use.

## Limitations
- Scanned PDFs (images of pages) have no text to read. Run OCR first (e.g. Adobe Acrobat "Recognize text").
- Old `.doc` files are not supported; save as `.docx`.
- Jurinex is not called automatically; its draft is pasted in.
- Long documents cost more tokens, because every part is read once when generating the instruction, and again by each model if you tick "Also send the full document text".
- Runs on your computer only. For a team, host it behind your own sign-in.

## Branding
Logos live in `public/brand/`: `jurinex-logo.png`, `jurinex-logo-dark.png` (dark mode), `jurinex-icon.png` (tab icon), `tuebiluf-logo.png`, `tuebiluf-logo-dark.png`. Replace a file with one of the same name to change it.

## Rubric (default weights, editable in Settings)
| Criterion | Weight | What the judges check |
|---|---|---|
| Legal accuracy | 18% | Right laws (Contract Act, DPDP Act 2023, Arbitration Act 1996, Specific Relief Act), applied correctly |
| Completeness | 12% | Every requirement in the prompt plus standard clauses |
| Structure & format | 8% | Clause order, numbering, defined terms, recitals, execution block |
| Citations & authorities | 10% | Correct Acts and sections, no made-up law |
| Enforceability & risk | 10% | Would hold up in court; valid arbitration clause; no void terms (e.g. Section 27) |
| Clarity & precision | 6% | Unambiguous wording, "shall"/"may" used correctly |
| Prompt adherence | 10% | Party names, cities, term, survival, seat exactly as given |
| Indian practice | 6% | Stamp duty note, company seal, authorised signatory and witness lines |
| Data protection | 6% | DPDP consent, purpose limitation, breach notice, erasure |
| Balance & mutuality | 5% | Truly reciprocal, not tilted to one party |
| Usability | 5% | Clear placeholders, no leftover notes or markdown, client-ready |
| Length & efficiency | 4% | Thorough without padding |

Each criterion is scored 1–10; the total is the weighted score out of 100, averaged across judges. Judges are told that a draft which misses something the prompt required should lose to a shorter draft that covers everything.

## Updating from an earlier version (do this on each computer)
The zip always has the app files at its top level (README.md, server.js, export.js, package.json, public\). Windows "Extract All" puts them in a folder named after the zip.
1. Close the black window where the lab is running (or press Ctrl+C in it).
2. Unzip the new version. Open the unzipped folder, select everything (Ctrl+A), copy (Ctrl+C), open your lab folder (for example `Documents\jurinex-test-lab`), paste (Ctrl+V) and choose **Replace the files in the destination**. Your `.env` and the `runs` folder are not in the zip, so your keys and history stay.
3. In the lab folder, click the address bar, type `cmd`, press Enter, then run `node server.js`. Refresh the browser page at http://localhost:5177. Keys saved in Settings stay.

Third-party libraries in `public/vendor/`: PDF.js 3.11.174 (Apache 2.0) and Mammoth 1.13.0 (BSD-2), licences included.

## Notes
- **Judge bias:** a model tends to favour its own writing. The default panel of all three judges, averaged, offsets this. Use one judge only for quick checks.
- **Model IDs** default to the newest flagships as of December 2026 (`claude-opus-5-5`, `gpt-6.2-astra`, `gemini-4-carbon`). Change them in Settings or `.env` if your account uses others.
- **Long drafts:** current models "think" before writing, and that thinking counts against the output limit. So limits are set to each model's maximum (Claude 128,000 tokens, streamed; GPT 128,000; Gemini 65,536). If a reply still stops at the limit, the lab asks the model to continue from where it stopped, up to 3 times, and joins the parts. The draft column says when this happened, and warns if a draft is still cut off. Limits can be changed in `.env` (`CLAUDE_OUTPUT_LIMIT`, `OPENAI_OUTPUT_LIMIT`, `GEMINI_OUTPUT_LIMIT`, `MAX_CONTINUES`).
- **Claude refusals:** Claude requests ask Anthropic to retry on a fallback model if the chosen model declines; the column shows which model answered.
- APIs used: Anthropic Messages, OpenAI Responses, Gemini `generateContent`.
- The server binds to 127.0.0.1 only. To host it for a team, put it behind your own auth.
