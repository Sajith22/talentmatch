# TalentMatch

A recruitment app in which an AI matching agent ranks 472 CVs against 10 job descriptions. Each candidate gets a score out of 100 (skills 50, experience 30, designation 20), the job's inferred expected years, matched and missing skills **with the CV quote that proves each match**, and a one-line reason.

**Live app:** https://talentmatch-jet.vercel.app (login: `reviewer` / password shared privately)

Built with Next.js 16 (App Router), Node.js 24, PostgreSQL (`pg` when hosted; embedded PGlite locally) and Groq (`openai/gpt-oss-120b`) through an OpenAI-compatible API.

> **History.** This was a 24-hour take-home assignment. After the interview I rebuilt the matching stage to follow the brief's two-stage design (shortlist, then LLM agent), replaced a skill-alias table that had been tuned by reading the CVs, fixed parsing and consistency bugs, and kept the old rule-based matcher as a baseline to compare against. The git history shows both versions.

---

## Run it locally

Requires Node.js 24 and the assessment data (`Data.zip`, extracted so that `corpus/` and `queries/` sit directly inside one folder). The data is not in this repository.

```sh
npm ci
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
```

In `.env`, leave `DATABASE_URL` empty to use the embedded database in `.local/`, or set a PostgreSQL URL. To run the AI agent, set `LLM_ENABLED=true` and the `LLM_*` values (a free Groq key works). With `LLM_ENABLED=false` everything still runs on the rule baseline.

```sh
npm run import -- /path/to/Data   # 1. load 10 jobs + 472 CVs (replaces the previous import)
npm run match                     # 2. score every pair, save to the DB, write results/top10.csv
npm run dev                       # 3. http://localhost:3000
```

- `npm run match -- --job=44719` re-runs matching for one job (the "re-run matching" requirement).
- `npm test` runs 25 offline tests (the LLM is mocked). `npm run test:llm:live` makes two real API calls with a synthetic CV to check the key and model.
- Stop `npm run dev` before importing or matching when using the embedded database (it allows one process at a time).

## Data loading and CV extraction

`scripts/import.js` reads every file in `queries/` and `corpus/` and saves them in one transaction. Parsing is plain regular expressions in [`lib/parse.js`](lib/parse.js); no LLM is involved, so extraction is fast, free and repeatable.

| Field | How |
|---|---|
| Candidate ID | The file name. Never the name or email: 472 CVs share 242 names, and the paired CVs differ (companies, cities), so each file is its own record. |
| Name | First line. |
| Email, phone | Regex over the contact block (the lines before the first section heading). |
| Skills | Lines under a heading containing "skill" or "competenc", split on commas, semicolons and pipes. |
| Work history | Roles under experience headings. Three layouts are recognised: title / company / dates on separate lines; `Company` then `Title    Dates` (date column); and pipes, either `Company \| City \| Dates` under a title line or `Title \| Company \| Dates` on one line. |
| Current designation and company | The most recent role (current roles first, then latest end date). |
| Total experience | Months covered by the union of all role date ranges, so overlapping roles count once. "Present", "Current", "Now" and "Till date" mean the run date (pinned to 2026-11-10, the assignment date). A year-only range such as `2014 - 2017` runs from January of the first year to December of the last. |
| Raw text | Stored verbatim and shown on the candidate page. |

Missing details are stored as empty and shown as "Not in CV". On this dataset every CV yields a work history, an email and a skills list, and no date range is left unparsed. `docs/manual-check.md` holds ten hand-checked profiles.

Job titles come from the first line, or from "We are seeking a … to join" when the file has no title line (job 46795). Required skills are the bullets under "Required Skills" / "About Required Skills".

## How matching works

```
472 CVs ──► Stage 1: shortlist (BM25, all CVs, per job) ──► top 30 ──► Stage 2: AI agent (one LLM call per pair)
       └──────────────► rule baseline (every pair, no LLM) ──► ranks everyone the agent did not score
```

### Stage 1: shortlist ([`lib/shortlist.js`](lib/shortlist.js))

Calling an LLM for all 4,720 pairs would be slow and far over a free tier's limits, so a cheap pass picks the CVs worth the agent's time. For each job, two Okapi BM25 rankings are scaled to 0–1 and added:

- **CV relevance:** the job title and required skills as the query, over each CV's text.
- **Title relevance:** the job title as the query, over candidates' current titles.

The title half matters. With CV relevance alone, the Paralegal job's shortlist was led by compliance officers whose CVs repeat privacy vocabulary, and several plain "Paralegal" CVs fell outside the top 30. The shortlist size is `SHORTLIST_SIZE` (default 30, the low end of the brief's 30–50, chosen to fit Groq's free daily token quota).

### Stage 2: the AI agent ([`lib/agent.js`](lib/agent.js))

One LLM call per shortlisted pair. The model makes only the judgments that need language understanding:

1. **Skills.** For each required skill, is it shown in the CV, counting equivalent wording ("POS" or "operated the cash register" shows *POS Systems Operation*)? Every "yes" must come with a short **verbatim quote** from the CV.
2. **Designation.** Is the candidate's current title the `same`, a `related`, or an `unrelated` role compared with the job title?

The code then does everything that can be checked or computed:

- **Each quote is verified** against the CV (ignoring case, dash style, bullets and spacing). A skill whose quote is not in the CV is not counted, and the UI lists it as "not counted". This is what stops the model from inventing a match.
- The response must list every required skill exactly once and use a known label, or it is retried once and then that pair falls back to the baseline score.
- Points and the reason are computed in code from verified facts only, so the reason can never claim something the score does not reflect.

Once per job, the agent also **infers expected years** from the title and description (an integer 0–15 with a one-sentence reason). It is stored on the job and shown on the job page.

The CV text sent to the model starts at the first section heading, so the name, address and contact block stay local. Emails, `+` phone numbers and URLs later in the text are masked. The model sees no candidate ID.

### Scoring each factor ([`lib/matching.js`](lib/matching.js))

| Factor | Points | Rule |
|---|---|---|
| Skills | 50 | `50 × matched / required` |
| Experience | 30 | `30 × min(total years / expected years, 1)`; full points when 0 years are expected |
| Designation | 20 | same 20, related 10, unrelated 0; no current title in the CV gives 0 |

Ranking within a job: candidates scored by the agent first (by total, then skills score, then shortlist relevance, then lower CV ID), followed by everyone else in baseline order. Each row records which stage scored it, and the UI labels it.

### The rule baseline

Every pair is also scored without an LLM, using the same formulas:

- **Skills:** whole-token matching (so "Java" ≠ "JavaScript", "C" ≠ "C#"), plural forms, acronyms built from a skill's initials ("Extract, Transform, Load" → ETL, "International English Language Testing System" → IELTS, "Truth In Lending Act" → TILA), and five standard abbreviations (POS, HVAC, BI, CRM, KPI). There is deliberately no hand-written synonym list built from the CVs.
- **Designation:** word overlap between titles (shared 5+ letter stems count, so "Housekeeper" matches "Housekeeping Cleaner").
- **Expected years** (also the agent's fallback): director/head/VP 8; senior/lead/manager/regional 5; cashier/cleaner/housekeeping/junior/intern 1; otherwise 3.

The baseline ranks everyone outside the shortlist, takes over when `LLM_ENABLED=false`, and is the comparison point below.

### Rate limits, caching and failures

- Groq's free tier allows about 8,000 tokens per minute and caps tokens per day; one pair costs roughly 1,200–2,000 tokens. On HTTP 429 the client waits as long as the provider asks and retries. If the wait is long (a daily quota is used up), the run stops **without saving anything**.
- Every validated judgment is cached in `llm_outputs`, keyed by a hash of prompt version, model and input. Re-running continues where it stopped, and identical inputs give identical results.
- A bad key or model stops the run with a clear message. A single malformed answer falls back to the baseline for that pair and is reported in the job's status note, which the job page shows.

## Comparing the two approaches

The full agent run finished on 2026-12-07. All 10 jobs have 30 agent-scored candidates each (300 LLM judgments, none falling back to rules). Groq's free tier allows roughly 200K tokens a day, so the run was spread over four days; cached judgments let each day resume where the last stopped. Every number below is from the database (`matches.rank` vs `matches.baseline_rank`).

| Job | Expected years: rule → agent | Top-10 overlap | Best score: baseline → agent | Baseline #1's rank under the agent |
|---|---|---|---|---|
| Healthcare Data Analyst | 3 → 3 | 5/10 | 70.83 → 79.58 | 6 |
| Senior Mechanical/HVAC Engineer | 5 → 6 | 6/10 | 58.33 → 81.67 | 3 |
| IELTS Teacher | 3 → 3 | 9/10 | 65.00 → 70.00 | 5 |
| Failure Analysis Engineer | 3 → 3 | 4/10 | 61.43 → 90.00 | 7 |
| Regional Facilities Manager | 5 → 6 | 8/10 | 75.00 → 85.00 | 1 |
| Retail Mortgage Loan Closer | 3 → 3 | 6/10 | 82.35 → 81.18 | 2 |
| Sales Director, ProductFE | 8 → 8 | 3/10 | 82.86 → 92.86 | 19 |
| Cashier | 1 → 0 | 7/10 | 90.00 → 100 | 10 |
| Paralegal, Privacy and Information Management | 3 → 2 | 6/10 | 57.69 → 73.08 | 2 |
| Housekeeping Cleaner | 1 → 0 | 8/10 | 83.33 → 100 | 2 |

What this shows:

- **The two approaches agree on about 60% of each top 10** (62 of 100 places), and the baseline's #1 stays in the agent's top 3 for 5 of 10 jobs. They are not ranking different populations; the agent reorders the strongest group.
- **The agent credits equivalent wording the baseline misses.** Best scores rise on 9 of 10 jobs, most where skills are phrased as long descriptions: Failure Analysis Engineer 61 → 90 ("Strong analytical thinking and problem-solving abilities"), HVAC Engineer 58 → 82 ("Building services engineering"). Token matching cannot see that "operated the point-of-sale terminal" shows *POS Systems Operation*; the agent can, and must quote the line.
- **The claims are grounded.** Of 1,611 skills the model marked as shown, 21 (1.3%) came with a quote that was not found in the CV and were dropped as unverified; 1,590 count, each with its quote stored and shown in the UI.
- **Designation is judged by meaning, not words.** The Sales Director case is the largest change: the baseline's #1 is a *Sales Manager* (word overlap with "Sales Director"), whom the agent labels *related* (10/20) and ranks 19th, behind two candidates whose current title is *Director of Sales* (*same*, 20/20).
- **Expected years** match the title rule on 5 jobs and differ by one year on 5, where the description adds information (entry-level Cashier and Cleaner 0, Paralegal 2, senior HVAC and Facilities roles 6).
- **The shortlist is the agent's main limit.** For 5 jobs, 1 to 3 of the baseline's top 10 were outside the BM25 shortlist of 30, so the agent never saw them; they keep their rule score and rank below the 30 agent-scored CVs. A larger shortlist (or a union of BM25 and baseline top 10) would close this, at more tokens per job.

## Database tables

| Table | Holds |
|---|---|
| `jobs` | title, description, required skills, expected years with method (`llm`/`rule`) and reason, last run's status note |
| `candidates` | extracted profile, raw CV text, work history (JSON) |
| `matches` | one row per job × candidate: rank, stage (`agent`/`baseline`), factor scores (a CHECK keeps them summing to the total), designation label, matched/missing skills, evidence quotes, unverified claims, reason, shortlist score, baseline score and rank |
| `llm_outputs` | cache of validated LLM judgments |

The import and each matching run write in one transaction; `results/top10.csv` is written only after the transaction commits.

## AI tools and APIs used

- **Groq API, `openai/gpt-oss-120b`**, for the matching agent (skill evidence, designation labels, expected years).
- **AI coding assistants:** Google Antigravity for the original 24-hour submission; Claude Code for the post-interview rebuild of the matching stage, the fixes and this README. I reviewed the code and can explain every part of it.

## Known limitations

- **Experience is total career length,** as the brief specifies. Ten years in an unrelated field earns full experience points. The designation and skills factors carry the relevance.
- **Score saturation.** For simple roles (Cashier, Housekeeping Cleaner) many candidates reach the same total, and ties are ordered by skills score and then shortlist relevance.
- **The shortlist decides who gets the agent's attention.** A strong CV that BM25 ranks below the cut-off is scored only by the baseline. The job page shows each row's stage, so this is visible.
- **LLM judgments can vary between models.** Results are cached per model, and the verified quotes let a reviewer check each skill claim.

## With more time

- Label a relevance sample per job and measure precision@10 / NDCG for both approaches instead of judging by reading.
- Count only relevant experience (years in roles related to the job).
- Let recruiters adjust the 50/30/20 weights and compare two candidates side by side.
- A "Re-run matching" button that queues a background job (the hosted function time limit is too short to run 300 LLM calls inline).

## Reviewer access

`proxy.js` adds HTTP Basic Auth. When `REVIEW_PASSWORD` is set, the username is `reviewer`. When it is unset and the app is not deployed (no `VERCEL`, no `DATABASE_URL`), the login is skipped for local development.
