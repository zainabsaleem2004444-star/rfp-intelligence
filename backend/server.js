// server.js
// Backend proxy for the RFP Intelligence app.
//
// Why this exists: the Gemini API key must never live in browser/frontend code.
// Anyone can open dev tools and read it out of page source or network requests
// if it's called from the browser directly. This server holds the key in an
// environment variable (.env, NOT committed to git) and the frontend calls
// THIS server instead of calling Google directly.

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 3001;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!GEMINI_API_KEY) {
  console.error('\n[FATAL] GEMINI_API_KEY is not set.');
  console.error('Create a .env file in /backend (copy .env.example) and paste your key in.\n');
  process.exit(1);
}

// --- CORS ---
// In dev, allow your local frontend. In production, set FRONTEND_ORIGIN in .env
// to your deployed frontend's URL and lock this down (avoid '*').
const allowedOrigin = process.env.FRONTEND_ORIGIN || '*';
app.use(cors({ origin: allowedOrigin }));

// RFP text can now include several concatenated documents (base RFP + addenda),
// so the body limit is a bit more generous than before.
app.use(express.json({ limit: '8mb' }));

// --- Basic rate limiting ---
// Protects your free Gemini quota from being burned by retries/abuse.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,                  // 30 requests per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a few minutes and try again.' }
});
app.use('/api/', limiter);

// --- Health check ---
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

// --- Fixed company evaluation checklist ---
// This replaces the old free-text "strengths" / "gaps" fields the frontend used to
// send. Instead, every RFP is scored against this single, fixed internal checklist
// (Financial/Accounting, Legal, Operations, Technical) so results are consistent
// and no longer depend on what a user happened to type into a textbox.
//
// NOTE: a few items in this checklist are explicit hard decision rules (e.g. the
// NET30 payment-terms rule and the $5M insurance threshold). Those are called out
// separately in buildPrompt() so the model applies them deterministically rather
// than treating them as soft, judgment-based criteria like the rest of the list.
const COMPANY_CHECKLIST = `
FINANCIAL / ACCOUNTING CHECKLIST
- Payment Terms: Review the payment schedule, including milestones, retainage, and any penalties for late payments.
- Financial Stability Requirements: Check if the RFP requires financial statements or proof of financial stability. The company can only provide UNAUDITED financial statements (no audited statements available).
- Insurance Requirements: Ensure the company can meet any insurance requirements stated in the RFP.
- Profitability Analysis: Assess potential profitability by comparing expected revenue against projected costs.
- Bid Bond: Note whether a bid bond is required and its amount/percentage.

LEGAL CHECKLIST
- Eligibility Criteria: relevant experience, registration requirement, financial statement of previous year.
- Capability: qualified personnel, technical know-how.
- Quantum of Input Required: expected revenue generation, period of implementation, insurance coverage, compliance of law.
- Compliance Requirements: verify the project complies with relevant laws and regulations, including data protection laws.
- State Registration: verify if the company must be registered in the state where the project is executed.
- E-Verify: check if the RFP requires use of the E-Verify system.
- Contractual Obligations: review terms and conditions for acceptability, including termination clauses, liability limits, and dispute resolution mechanisms.

OPERATIONS CHECKLIST
- Required Forms: identify all required forms to complete and sign (certifications, compliance forms, declarations), including: Insurance Requirement form, Information Form (Tax ID, Owner Name, % of ownership), Small Business (MD) certification, MBE certification (specify type), Workers Comp Insurance certification, and a "Business with Iran" disclosure/certification.
- Submission Deadlines: ensure all forms are completed accurately and submitted by the required deadlines.
- Document Compliance: verify all documents comply with the RFP's formatting and submission requirements.
- Signatory Authority: ensure the correct individuals with the necessary authority sign the forms.
- Checklist of Required Documents: cross-check the RFP to ensure all required documents/forms are included in the submission.
- Vendor Registration: identify what specific information is needed to complete any vendor/eProcurement registration.

TECHNICAL CHECKLIST
- Scope of Services/Products: the company's core offerings are Identity and Access Management (IAM) and cybersecurity solutions. Assess whether the RFP's scope aligns with these offerings.
- Technical Requirements: review technical specifications to ensure they match the company's capabilities.
- Compliance with Industry Standards: ensure the RFP's technical requirements adhere to industry standards and best practices the company follows.
- Security Considerations: assess whether the RFP's security requirements (data protection, encryption, access controls) can be met.
- Integration Needs: determine if the project requires integration with other systems and whether the company can support this.

HARD DECISION RULES (apply these deterministically — they override general judgment for these two specific items):
1. PAYMENT TERMS: If the RFP's stated payment terms are NET30 (or faster, e.g. NET15/NET10/due on receipt), this is a GO on payment terms. If the payment terms are slower than NET30 (e.g. NET45, NET60, NET90, or any retainage/payment schedule slower than 30 days), this is NOT an outright NO-GO — it must be flagged as "needs_review" with a note that it requires escalation to Accounting for approval before proceeding.
2. INSURANCE REQUIREMENTS: If the RFP's required insurance coverage (general liability / cyber liability / professional liability, whichever is specified) is $5,000,000 (\$5M) or less, this is a GO on insurance. If the RFP requires more than $5,000,000 in coverage, this is a hard NO-GO / disqualifier on insurance — the company cannot meet it.
`;

// --- Main analysis endpoint ---
// Frontend sends: { rfpText }
// rfpText may contain multiple concatenated source documents, each preceded by a
// "===== SOURCE DOCUMENT: filename =====" marker, and (for PDFs) "[PAGE N]" markers
// within each document. We build the prompt server-side, call Gemini with the
// server-side key, and return the parsed JSON result to the frontend.
app.post('/api/analyze', async (req, res) => {
  try {
    const { rfpText } = req.body;

    if (!rfpText || typeof rfpText !== 'string' || rfpText.trim().length < 200) {
      return res.status(400).json({ error: 'rfpText is missing or too short. Upload a valid RFP document.' });
    }

    const prompt = buildPrompt(rfpText);
    const result = await callGemini(prompt);
    res.json(result);

  } catch (err) {
    console.error('Analysis error:', err.message);
    res.status(502).json({ error: err.message || 'Analysis failed. Please try again.' });
  }
});

function buildPrompt(rfpText) {
  // gemini-2.5-flash supports roughly 1M input tokens (~4M characters), so
  // 120k chars (~30-40k tokens) was needlessly tight and could silently cut
  // off the 2nd-5th document when several files are concatenated together —
  // making it look like only the first document got analyzed. Raised to
  // 600k chars (~150-200k tokens), which comfortably fits several full RFPs
  // + addenda while leaving headroom for the 65536-token output cap.
  const MAX_CHARS = 600000;
  if (rfpText.length > MAX_CHARS) {
    console.warn(`RFP text (${rfpText.length} chars) exceeds MAX_CHARS (${MAX_CHARS}); truncating. Later source documents may be cut off.`);
  }
  const truncated = rfpText.length > MAX_CHARS ? rfpText.slice(0, MAX_CHARS) + '\n\n[TRUNCATED]' : rfpText;

  return `You are a proposal/bid analyst. Analyze the following RFP document text against the company's fixed internal evaluation checklist (Financial/Accounting, Legal, Operations, Technical) provided below. Return ONLY valid JSON, no markdown fences, no commentary, matching exactly this schema:

{
  "deliverables": [
    {"title": "string", "description": "string", "mandatory": true, "estimate_weeks": 2, "line_ref": "string - the S.No/line-item number or product code from the pricing/bid schedule table this deliverable corresponds to, if the RFP has one (e.g. 'Line 14' or 'FIP-Cloud-Edge-EXT'), otherwise omit"}
  ],
  "evaluation_criteria": [
    {"name": "string", "weight_percent": 35, "description": "string"}
  ],
  "submission_requirements": [
    {
      "category": "string - a natural grouping for this item based on what kind of thing it is. Use categories like: 'Mandatory Actions & Procedural Steps' (things the company must DO — attend a mandatory pre-proposal conference, register in a vendor/eProcurement portal, submit a letter of intent, complete a site visit, submit questions by a deadline, deliver the proposal to a specific place/format/time), 'Agreements & Certifications to Sign' (non-collusion affidavit, conflict-of-interest disclosure, W-9, acceptance of contract terms/general conditions, addenda acknowledgment forms), 'Forms & Documents to Submit' (cover letter, executive summary, technical proposal, resumes/staffing plan), 'Cost/Price Proposal Submission', 'Bonding & Insurance Requirements' (bid bond, performance bond, certificates of insurance), 'Licenses & Registrations', 'References & Past Performance Submissions', 'Proposal Format & Packaging Requirements' (page limits, number of copies, sealed envelope labeling, binding/tab requirements). Do NOT group these by internal department (Legal/Accounting/Technical/Operations) — group only by the nature of the item itself.",
      "items": [
        {
          "name": "string - short name of the specific thing the company must do, sign, or submit",
          "description": "string - phrase this as an action the company must complete for the proposal to be accepted/compliant (e.g. 'Sign and submit the Non-Collusion Affidavit', 'Attend the mandatory pre-proposal conference on [date/time] at [location]', 'Register as a vendor in the eProcurement portal before submitting', 'Submit the proposal in a sealed envelope labeled per Section 2.3 by 2:00 PM local time on the deadline date'), including any format, length, deadline, or content requirements the RFP specifies.",
          "requirement_type": "Action/Event to Complete" | "Form/Certification to Sign" | "Document to Submit" | "Deadline/Procedural Step" | "Agreement to Accept",
          "requirement_level": "mandatory" | "optional" | "conditional",
          "condition": "string - REQUIRED if requirement_level is 'conditional', otherwise omit or leave empty. Describe the specific trigger condition from the RFP text, e.g. 'Required only if the proposal value exceeds $500,000' or 'Required only if claiming MBE subcontracting credit'.",
          "location_reference": "string - prefer 'Page N' (or 'Pages N-M') taken from the nearest preceding '[PAGE N]' marker in the source text. If no such marker precedes this text (e.g. it came from a .docx/.txt source with no page markers), fall back to the nearest visible section/article/clause heading or number in the text (e.g. 'Section 4.2' or 'Article III, Submission Requirements'). Only use 'Not specified in source' if truly nothing locates it.",
          "source_document": "string - the filename from the nearest preceding '===== SOURCE DOCUMENT: ... =====' marker in the source text."
        }
      ]
    }
  ],
  "compliance_departments": [
    {
      "department": "Legal" | "Accounting" | "Technical" | "Operations" | "Other",
      "items": [
        {
          "requirement": "string - short name of the requirement",
          "rfp_excerpt": "string - the actual clause/line from the RFP this is based on, close-paraphrased with exact numbers, dates, dollar amounts, or percentages preserved. This is shown side-by-side against the company's position, so it must be specific, not generic.",
          "status": "met" | "gap" | "needs_review",
          "company_position": "string - what the company's fixed evaluation checklist says about this specific requirement (its stated capabilities, limitations, or hard decision rules — see checklist below). If the checklist doesn't address this specific requirement at all, say so explicitly (e.g. 'Not addressed in company checklist').",
          "reason": "string - 1-2 sentence explanation of exactly why this requirement was marked met/gap/needs_review, directly connecting the rfp_excerpt to the company_position. For 'gap' items this must clearly state what is missing or in conflict, so it reads as the specific reason this item was rejected.",
          "location_reference": "string - same rules as location_reference above: prefer 'Page N' from the nearest preceding '[PAGE N]' marker; otherwise the nearest visible section/article/clause heading; only 'Not specified in source' if truly unlocatable.",
          "source_document": "string - the filename from the nearest preceding '===== SOURCE DOCUMENT: ... =====' marker in the source text."
        }
      ]
    }
  ],
  "fit_score": 72,
  "recommendation": "GO" | "NO-GO" | "CAUTION",
  "recommendation_summary": "2-3 sentence summary of the recommendation",
  "key_reasons": ["short bullet reason 1", "short bullet reason 2", "short bullet reason 3"],
  "disqualifiers": ["any hard disqualifying requirement the company clearly fails, or empty array"]
}

Rules:
- fit_score is 0-100, reflecting how well the RFP's requirements match the company's fixed evaluation checklist (capabilities, eligibility, and the hard decision rules below) and how favorable the terms are, factoring in any gaps or disqualifiers.
- "GO" generally means fit_score >= 70 and no unaddressed disqualifiers. "NO-GO" generally means fit_score < 40 or a clear disqualifier the company cannot meet. "CAUTION" is the middle ground.
- estimate_weeks should be a realistic effort/duration estimate per deliverable based on its described scope, not a guess of zero.
- CRITICAL for deliverables completeness: if the RFP contains a pricing schedule, bid form, or line-item table (e.g. "Attachment D - Bid Price Form", a Scope of Work table with S.No/Qty/Product Code columns, or similar), you MUST create one deliverables entry for EVERY distinct line item in that table — including add-ons, optional add-ons, sandbox/test environments, training subscriptions, support packages, and any line item provided at $0.00/no charge. Do not consolidate multiple distinct line items into one deliverable, and do not omit line items just because they seem minor, duplicate-sounding, or free of charge. Before finalizing the deliverables array, count the line items in the RFP's pricing table and verify your deliverables array has the same count (or an explicit, deliberate consolidation noted in the description, not a silent drop). This is a common failure mode — RFPs with 12-20 line items have previously come back with only 8-9 deliverables because similar-sounding items (e.g. multiple "Edge" or "Sandbox" or "Additional" licenses for different identity types) were merged or skipped. Treat every row of the pricing table as its own required deliverable unless it is truly a duplicate of another row.
- For every submission_requirements item, set requirement_level correctly: use "mandatory" only if the RFP requires it unconditionally for every bidder; use "conditional" if the RFP requires it only when some stated trigger applies (e.g. "required if proposal value exceeds $X", "required if claiming a preference", "required if subcontracting"), and in that case you MUST fill in the condition field with the specific trigger from the RFP text; use "optional" only if the RFP presents it as a true bidder choice with no trigger condition at all (e.g. an optional add-on the bidder may offer). Do not label a conditional requirement as "optional" — a bond or form that becomes mandatory once a stated threshold is met is fundamentally different from something a bidder can simply choose to skip, and mislabeling it risks a bidder skipping something that was actually required for their situation.
- "deliverables" covers the scope-of-work items the winning company would build/deliver AFTER contract award (the project). "submission_requirements" covers everything the BIDDER must DO to submit a compliant, acceptable proposal — this is broader than just paperwork: include mandatory actions and events (attend a pre-proposal/pre-bid conference, register in a vendor portal, complete a site visit, submit questions by a deadline, deliver the proposal to a specific place/format/time), agreements and certifications the company must sign or accept (non-collusion affidavit, conflict-of-interest disclosure, acceptance of terms/general conditions, addenda acknowledgment), and documents to submit (forms, licenses, bonds, insurance certificates, financial statements, resumes/staffing plans, references, page-limited narrative sections, signature pages, samples). Think of submission_requirements as "everything standing between the company and having its proposal accepted as compliant." Do not mix the two lists — a scope-of-work item belongs in "deliverables"; a proposal-acceptance step, agreement, or submittable belongs in "submission_requirements".
- Group compliance_departments to match the kinds of requirements actually present (legal/contractual terms -> Legal; payment/financial/insurance/cost terms -> Accounting; system/security/architecture terms -> Technical; project management/timeline/staffing terms -> Operations). Only include departments that have at least one relevant requirement in this RFP.
- Do NOT group submission_requirements by department. Group only by the natural type of the item, using the category examples given in the schema as a guide, and set requirement_type on every item.
- Mark a compliance item "gap" only if the RFP's requirement directly conflicts with or exceeds what the checklist says the company can meet (e.g. a disqualifying threshold is breached). Mark "met" if the checklist clearly satisfies the requirement. Use "needs_review" if the checklist doesn't give enough information to say either way, or if a checklist item explicitly calls for escalation/manual review (see hard decision rules below).
- HARD DECISION RULES: the checklist includes two deterministic rules that you must apply exactly, not just as general guidance:
  (a) Payment terms: NET30 or faster => status "met" ("GO on payment terms"). Slower than NET30 (NET45/60/90, extended retainage, etc.) => status "needs_review", with the reason explicitly stating this must be escalated to Accounting for approval before proceeding. This is NOT automatically a "gap" — only escalation is required.
  (b) Insurance coverage: required coverage of $5,000,000 or less => status "met" ("GO on insurance"). Required coverage of more than $5,000,000 => status "gap" AND this item must also be added to the top-level "disqualifiers" array verbatim, since it is a hard NO-GO the company cannot meet.
  If the RFP doesn't state a specific payment-terms period or a specific insurance dollar amount, mark that item "needs_review" rather than guessing.
- Be specific and reference actual language/numbers from the RFP (deadlines, dollar amounts, percentages, page limits) where relevant.
- Every compliance item MUST include both rfp_excerpt (what the RFP actually requires, specific and quoted/paraphrased with numbers intact) and company_position (what the company said, or an explicit note that they said nothing about it) so the two can be displayed side by side.
- The "reason" field is mandatory for every compliance item, not just gaps -- it is the explanation a reviewer will read to understand the status at a glance. Never leave it generic ("does not meet requirement"); always say specifically what's missing, what conflicts, or what evidence satisfies it.
- The source text may contain multiple documents, each preceded by a "===== SOURCE DOCUMENT: filename =====" marker (used when the user uploaded more than one file, e.g. the base RFP plus addenda). For PDF sources only, page boundaries are marked inline with "[PAGE N]". For every compliance item and every submission_requirements item, set source_document to the filename from the nearest preceding SOURCE DOCUMENT marker, and set location_reference using the fallback order described in the schema: nearest preceding [PAGE N] marker first, then the nearest visible section/article/clause heading in the text, and only "Not specified in source" if genuinely neither exists. Always try the section/heading fallback before giving up — RFPs are almost always numbered or headed, so "Not specified in source" should be rare.
- Produce a thorough checklist: do not skip minor requirements. Aim to surface every distinct compliance-relevant requirement AND every distinct submission requirement in the RFP text, not just the major ones (e.g. don't skip a one-line requirement like "include a signed W-9", or a procedural line like "attend the mandatory pre-bid conference").
- IMPORTANT for long/dense RFPs (e.g. ones with lengthy Terms & Conditions exhibits): a complete, valid JSON response that finishes every array is far more useful than a longer response that gets cut off partway through a list. Generate submission_requirements and deliverables completely first — these are shorter, high-value lists and must never be left partial. If the RFP has an unusually large number of distinct compliance-relevant clauses, it is acceptable to consolidate closely related boilerplate clauses (e.g. several similar nondiscrimination/employment-law certifications) into fewer, well-described compliance_departments items rather than one entry per clause, so the response finishes cleanly. Never stop generating in the middle of an array — always close every list and the overall JSON object properly.
- Output strictly valid JSON. No trailing commas. No comments. No markdown code fences.

COMPANY FIXED EVALUATION CHECKLIST (use this — not any user-supplied text — as the sole basis for compliance_departments, company_position, fit_score, recommendation, and disqualifiers):
${COMPANY_CHECKLIST}

RFP DOCUMENT TEXT:
"""
${truncated}
"""`;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Gemini's free tier occasionally returns HTTP 503 with a "model is
// currently experiencing high demand" / "overloaded" message. This is a
// transient, Google-side capacity issue — it has nothing to do with how
// many documents were uploaded. It shows up more often on requests that
// take longer to generate (e.g. multi-document RFPs with a bigger prompt
// and a bigger expected output), simply because a longer request has a
// longer window to land during a spike. Retrying with backoff absorbs
// almost all of these automatically instead of surfacing them to the user.
async function callGeminiOnce(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        // Dense, legally-heavy RFPs (long Terms & Conditions exhibits, lots of
        // compliance items) can produce a very large JSON response. Without an
        // explicit cap, generation can be cut off mid-array before it finishes
        // later fields — which is why submission_requirements (now placed earlier
        // in the schema, see buildPrompt) or compliance items were coming back
        // partial. gemini-2.5-flash supports up to 65536 output tokens; asking
        // for the max gives long RFPs the room they need.
        maxOutputTokens: 65536
      }
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    let msg = `Gemini API error (HTTP ${resp.status})`;
    try {
      const j = JSON.parse(errText);
      msg = j.error?.message || msg;
    } catch (e) { /* ignore parse failure, use default msg */ }
    const err = new Error(msg);
    err.status = resp.status;
    throw err;
  }

  const json = await resp.json();
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Empty response from Gemini. Try again.');

  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '');

  try {
    return JSON.parse(cleaned);
  } catch (e) {
    const err = new Error('Gemini returned malformed JSON. Try analyzing again.');
    err.status = 'PARSE';
    throw err;
  }
}

// Retries on 503 (overloaded) and 429 (rate limited) with exponential
// backoff + jitter. Does NOT retry on 400/403/etc — those are real
// problems (bad key, bad request) that a retry won't fix.
async function callGemini(prompt, maxRetries = 4) {
  let attempt = 0;
  let lastErr;

  while (attempt <= maxRetries) {
    try {
      return await callGeminiOnce(prompt);
    } catch (err) {
      lastErr = err;
      const retryable = err.status === 503 || err.status === 429;
      if (!retryable || attempt === maxRetries) throw err;

      const backoffMs = Math.min(2000 * Math.pow(2, attempt), 20000) + Math.random() * 500;
      console.warn(`Gemini call failed (status ${err.status}), retrying in ${Math.round(backoffMs)}ms (attempt ${attempt + 1}/${maxRetries})...`);
      await sleep(backoffMs);
      attempt++;
    }
  }

  throw lastErr;
}

app.listen(PORT, () => {
  console.log(`RFP Intelligence backend running on http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
});