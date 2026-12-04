import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { parse as parseCsv } from 'csv-parse/sync';
import { parseCandidate, parseJob, parseDateRange, mergeIntervals, CONFIG, cvForModel } from '../lib/parse.js';
import { baselineScore, byScore, designationByOverlap, factorScores, inferExpectedYears, initialism, matchSkillToken, skillTerms } from '../lib/matching.js';
import { buildIndexes, shortlist } from '../lib/shortlist.js';

test('skill matching uses token boundaries and literal matching for symbols', () => {
  // "Java" must not match "JavaScript"
  assert.equal(matchSkillToken('Proficient in JavaScript development', 'Java'), false);
  assert.equal(matchSkillToken('Proficient in Java development', 'Java'), true);

  // "C" must not match "C#" or "C++"
  assert.equal(matchSkillToken('Skilled in C# and .NET', 'C'), false);
  assert.equal(matchSkillToken('Skilled in C++ programming', 'C'), false);
  assert.equal(matchSkillToken('Skilled in C programming', 'C'), true);

  // "C++", "C#", and "Node.js" must match literally
  assert.equal(matchSkillToken('Experience with C++ systems', 'C++'), true);
  assert.equal(matchSkillToken('Experience with C programming', 'C++'), false);

  assert.equal(matchSkillToken('Expert in C# backend APIs', 'C#'), true);
  assert.equal(matchSkillToken('Expert in C backend APIs', 'C#'), false);

  assert.equal(matchSkillToken('Building apps with Node.js and Express', 'Node.js'), true);
  assert.equal(matchSkillToken('Building apps with Node or JS', 'Node.js'), false);
});

test('baseline counts acronyms built from a skill\'s initials, both ways', () => {
  assert.equal(initialism('Extract, Transform, Load'), 'ETL');
  assert.equal(initialism('Test of English as a Foreign Language'), 'TOEFL');
  assert.equal(initialism('International English Language Testing System'), 'IELTS');
  assert.equal(initialism('Customer Service'), null, 'two-letter initialisms are too ambiguous');
  assert.ok(skillTerms('POS Systems Operation').includes('point of sale'));
  assert.ok(skillTerms('Heating, Ventilation, and Air Conditioning (HVAC) design and optimization').includes('HVAC'));

  const job = { id: 'j', title: 'Data Engineer', skills: ['Extract, Transform, Load'] };
  const candidate = { id: 'c', designation: 'Data Engineer', experience: 4 };
  const result = baselineScore(job, candidate, ['Built ETL pipelines in Airflow'], 3);
  assert.deepEqual(result.matched, ['Extract, Transform, Load']);
  assert.equal(result.evidence['Extract, Transform, Load'], 'Built ETL pipelines in Airflow');
  assert.ok(matchSkillToken('Managed residential mortgages', 'Mortgage'), 'plural forms match');
});

test('date parsing handles all required formats, separators, and current tokens in one table', () => {
  const pinnedDate = new Date('2026-11-10');
  // Pin currentDate in config for deterministic testing
  CONFIG.currentDate = pinnedDate;

  // Single test table covering all specified formats, separators, and end tokens
  const table = [
    // Standard formats with en-dash
    { input: '01/2021 – Present', expectedMonths: 71, desc: 'MM/YYYY to Present with en dash' },
    { input: '2021.01 – 2023.06', expectedMonths: 30, desc: 'YYYY.MM to YYYY.MM with en dash' },
    { input: '2014 - 2017', expectedMonths: 48, desc: 'Year-only range YYYY - YYYY (Jan start year to Dec end year)' },
    { input: 'January 2021 – Present', expectedMonths: 71, desc: 'Full month MMMM YYYY to Present with en dash' },
    { input: 'Sept 2019 – Jun 2021', expectedMonths: 22, desc: 'Abbreviated month Sept YYYY to Jun YYYY with en dash' },
    { input: 'Jan 2019 – Dec 2020', expectedMonths: 24, desc: 'Jan YYYY to Dec YYYY with en dash' },

    // End tokens: "Current", "Now", "Till date"
    { input: '01/2021 - Current', expectedMonths: 71, desc: 'Hyphen separator with Current' },
    { input: '01/2021 — Now', expectedMonths: 71, desc: 'Em dash separator with Now' },
    { input: '01/2021 to Till date', expectedMonths: 71, desc: 'Word "to" separator with Till date' },

    // Separators: en dash (–), em dash (—), hyphen (-), and "to"
    { input: 'Jan 2019 - Dec 2020', expectedMonths: 24, desc: 'Hyphen separator' },
    { input: 'Jan 2019 — Dec 2020', expectedMonths: 24, desc: 'Em dash separator' },
    { input: 'Jan 2019 – Dec 2020', expectedMonths: 24, desc: 'En dash separator' },
    { input: 'Jan 2019 to Dec 2020', expectedMonths: 24, desc: 'to separator' }
  ];

  for (const row of table) {
    const range = parseDateRange(row.input, pinnedDate);
    assert.ok(range, `Expected "${row.input}" to be parseable (${row.desc})`);
    const months = range.to - range.from;
    assert.equal(months, row.expectedMonths, `Mismatch for "${row.input}" (${row.desc}): expected ${row.expectedMonths}, got ${months}`);
  }
});

test('unparseable ranges are logged and counted per candidate without being silently dropped', () => {
  const pinnedDate = new Date('2026-11-10');
  const logged = [];
  const originalWarn = console.warn;
  console.warn = (...args) => logged.push(args.join(' '));

  try {
    const raw = `Candidate Test
contact@example.com
Work History
Software Engineer
Tech Corp
Invalid Date Range - Ongoing
Did some coding.
Product Manager
Old Corp
2015 - 2018
Managed roadmap.`;

    const candidate = parseCandidate('cand-unparsed-1', raw, pinnedDate);
    assert.equal(candidate.unparsedCount, 1, 'Should count exactly 1 unparseable range');
    assert.ok(candidate.unparsedRanges.includes('Invalid Date Range - Ongoing'), 'Should store the unparsed range string');
    assert.ok(logged.some((msg) => msg.includes('cand-unparsed-1') && msg.includes('Invalid Date Range - Ongoing')), 'Should log unparseable range to console');
  } finally {
    console.warn = originalWarn;
  }
});

test('overlapping roles count once via interval merging (union not sum)', () => {
  // Counting convention:
  // Each calendar month is treated as a half-open unit interval [fromMonth, toMonth)
  // where fromMonth = year * 12 + startMonthIndex (0-indexed, inclusive)
  // and toMonth = year * 12 + endMonthIndex + 1 (inclusive of end month).
  //
  // Role A: 2018-01 to 2020-06 -> [2018*12 + 0, 2020*12 + 6) = 30 months.
  // Role B: 2019-01 to 2021-01 -> [2019*12 + 0, 2021*12 + 1) = 25 months.
  //
  // Sum of lengths = 30 + 25 = 55 months.
  // Union interval = [2018*12 + 0, 2021*12 + 1) = 37 months.
  // Expected month count: exactly 37 months (3.08 years).

  const roleA = [2018 * 12 + 0, 2020 * 12 + 6]; // 30 months
  const roleB = [2019 * 12 + 0, 2021 * 12 + 1]; // 25 months

  const merged = mergeIntervals([roleA, roleB]);
  assert.deepEqual(merged, [[2018 * 12 + 0, 2021 * 12 + 1]]);
  const totalMonths = merged.reduce((sum, [start, end]) => sum + (end - start), 0);
  assert.equal(totalMonths, 37, 'Union of overlapping roles must be exactly 37 months (not 55 months)');

  // Test full candidate experience calculation with these overlapping roles
  const raw = `Overlap Candidate
overlap@example.com
Work History
Role One
Company A
01/2018 – 06/2020
Evidence A
Role Two
Company B
01/2019 – 01/2021
Evidence B`;

  const candidate = parseCandidate('cand-overlap', raw, new Date('2026-11-10'));
  // 37 months / 12 = 3.08 years (rounded to 2 decimal places)
  assert.equal(candidate.experience, 3.08);
});

test('year-only ranges run from January of start year to December of end year (assumption)', () => {
  // Assumption: Year-only ranges (e.g. 2014 - 2017) run from January 1 of start year (month 0)
  // to December 31 of end year (month 12), representing 4 full years (48 months).
  const range = parseDateRange('2014 - 2017', new Date('2026-11-10'));
  assert.ok(range);
  assert.equal(range.from, 2014 * 12 + 0); // Jan 2014
  assert.equal(range.to, 2017 * 12 + 12); // Dec 2017
  assert.equal(range.to - range.from, 48); // 4 full years = 48 months
});

test('uses file identity and counts overlapping roles only once', () => {
  const raw = `Example Name
+94 77 123 4567 | user@example.com
Work History
Cashier
Shop One
January 2024 – Present
Process POS payments.
Retail Associate
Shop Two
January 2023 – December 2024
Restocked shelves.
Professional Skills
Cash handling, point of sale`;
  const candidate = parseCandidate('001', raw, new Date('2025-12-10'));
  assert.equal(candidate.id, '001');
  assert.equal(candidate.name, 'Example Name');
  assert.equal(candidate.designation, 'Cashier');
  assert.equal(candidate.company, 'Shop One');
  assert.equal(candidate.email, 'user@example.com');
  assert.equal(candidate.phone, '+94 77 123 4567');
  assert.equal(candidate.experience, 3);
  assert.deepEqual(candidate.skills, ['Cash handling', 'point of sale']);
});

test('extracts inline and both pipe-separated date layouts', () => {
  const inline = parseCandidate('101', 'Example\nWork Experience\nShop\nCashier     Jan 2021 - Dec 2022');
  assert.equal(inline.designation, 'Cashier');
  assert.equal(inline.company, 'Shop');
  assert.equal(inline.experience, 2);

  const titleAbove = parseCandidate('102', 'Example\nProfessional Experience\nDirector\nCompany | City | 2020 – 2022');
  assert.equal(titleAbove.designation, 'Director');
  assert.equal(titleAbove.company, 'Company');
  assert.equal(titleAbove.experience, 3);

  const oneLine = parseCandidate('103', [
    'Jane Doe', 'EXPERIENCE',
    'Software Engineer | Acme Corp | Jan 2019 – Dec 2021', '- Built services.',
    'Data Analyst | Beta Ltd | Jan 2016 – Dec 2018', '- Analysed data.'
  ].join('\n'));
  assert.deepEqual(oneLine.history.map(({ title, company }) => [title, company]), [['Software Engineer', 'Acme Corp'], ['Data Analyst', 'Beta Ltd']]);
  assert.equal(oneLine.experience, 6);
});

test('CV text for the model drops the name and contact block and masks contacts in the body', () => {
  const raw = 'Jane Doe\n12 High St\n+44 20 7946 0958 | jane@example.com\n\nEXPERIENCE\nCashier          Jan 2021 – Present\nCall me on +44 20 7946 0958 or jane@example.com, www.jane.dev\n2014 - 2017';
  const text = cvForModel(raw);
  assert.ok(!text.includes('Jane Doe') && !text.includes('High St'));
  assert.ok(text.includes('[phone]') && text.includes('[email]') && text.includes('[url]'));
  assert.ok(text.includes('Cashier Jan 2021 – Present'), 'runs of spaces are collapsed');
  assert.ok(text.includes('2014 - 2017'), 'date ranges are not mistaken for phone numbers');
});

test('baseline scoring follows 50/30/20, caps experience and records missing skills', () => {
  const job = parseJob('44719', 'Cashier\nAbout Required Skills:\n- POS Systems Operation\n- Shelf Restocking\n\nWhat We Offer');
  const candidate = { id: '1', designation: 'Cashier', experience: 7 };
  const match = baselineScore(job, candidate, ['Skills: POS'], 1);
  assert.deepEqual([match.total, match.skillsScore, match.experienceScore, match.designationScore], [75, 25, 30, 20]);
  assert.deepEqual(match.missing, ['Shelf Restocking']);
  assert.match(match.reason, /^1\/2 required skills \(POS Systems Operation\); 7 yrs documented vs 1 expected; currently Cashier \(same role\)\.$/);
  const weak = baselineScore(job, { id: '2', designation: null, experience: null }, ['postgraduate studies'], 1);
  assert.equal(weak.total, 0);
  assert.match(weak.reason, /no datable work history; current title unavailable/);
});

test('experience points scale below the expected years and a zero-year job gives full points', () => {
  assert.equal(factorScores({ matchedCount: 0, requiredCount: 4, years: 2.5, expectedYears: 5, designationLabel: 'unrelated' }).experienceScore, 15);
  assert.equal(factorScores({ matchedCount: 0, requiredCount: 4, years: 0, expectedYears: 0, designationLabel: 'unrelated' }).experienceScore, 30);
  assert.equal(factorScores({ matchedCount: 3, requiredCount: 4, years: 9, expectedYears: 5, designationLabel: 'related' }).total, 77.5);
});

test('designation overlap treats shared stems as a match and unrelated fields as zero', () => {
  assert.equal(designationByOverlap('Housekeeping Cleaner', 'Housekeeper'), 'same');
  assert.equal(designationByOverlap('Cashier', 'Cashier/Customer Service'), 'same');
  assert.equal(designationByOverlap('Healthcare Data Analyst', 'Business Data Analyst'), 'same');
  assert.equal(designationByOverlap('Regional Facilities Manager', 'Facilities Engineer'), 'related');
  assert.equal(designationByOverlap('Cashier', 'Mechanical Engineer'), 'unrelated');
  assert.equal(designationByOverlap('Cashier', null), 'unrelated');
});

test('one expected-years rule: seniority words in the title', () => {
  assert.equal(inferExpectedYears('Cashier').years, 1);
  assert.equal(inferExpectedYears('Housekeeping Cleaner').years, 1);
  assert.equal(inferExpectedYears('Healthcare Data Analyst').years, 3);
  assert.equal(inferExpectedYears('Regional Facilities Manager').years, 5);
  assert.equal(inferExpectedYears('Sales Director, ProductFE').years, 8);
});

test('ties break on skills, then shortlist relevance, then candidate ID', () => {
  const rows = [
    { candidateId: '9', total: 80, skillsScore: 40, shortlistScore: 1.2 },
    { candidateId: '2', total: 80, skillsScore: 40, shortlistScore: 1.5 },
    { candidateId: '1', total: 80, skillsScore: 30 },
    { candidateId: '5', total: 90, skillsScore: 20 }
  ].sort(byScore);
  assert.deepEqual(rows.map(({ candidateId }) => candidateId), ['5', '2', '9', '1']);
});

test('shortlist combines CV relevance with title relevance', () => {
  const candidates = [
    { id: '1', designation: 'Paralegal', text: 'Drafted contracts and legal research for a law firm.' },
    { id: '2', designation: 'Data Analyst', text: 'privacy information management data privacy information governance privacy' },
    { id: '3', designation: 'Chef', text: 'Cooked meals.' }
  ];
  const job = { title: 'Paralegal, Privacy and Information Management', skills: ['Legal Research', 'Data Privacy'] };
  const picked = shortlist(buildIndexes(candidates), job, 2).map(({ id }) => id);
  assert.deepEqual(picked.sort(), ['1', '2']);
});

test('extracts a job title from the first sentence', () => {
  const job = parseJob('46795', 'We are seeking a Paralegal, Privacy and Information Management to join our team.\nRequired Skills\n- Legal Research');
  assert.equal(job.title, 'Paralegal, Privacy and Information Management');
  assert.deepEqual(job.skills, ['Legal Research']);
});

test('results/top10.csv contains exactly 100 rows, 10 per job, ranks 1 to 10 with exact column order', () => {
  if (!existsSync('results/top10.csv')) return;
  const content = readFileSync('results/top10.csv', 'utf8');
  const records = parseCsv(content, { columns: true, skip_empty_lines: true });
  assert.equal(records.length, 100, 'Must have exactly 100 data rows');

  const expectedHeaders = ['job_id', 'rank', 'candidate_id', 'total_score', 'skills_score', 'experience_score', 'designation_score', 'reason'];
  assert.deepEqual(Object.keys(records[0]), expectedHeaders, 'Columns must match expected headers and order exactly');

  const jobs = new Map();
  for (const row of records) {
    if (!jobs.has(row.job_id)) jobs.set(row.job_id, []);
    jobs.get(row.job_id).push(row);
  }
  assert.equal(jobs.size, 10, 'Must cover 10 jobs');
  for (const [jobId, rows] of jobs.entries()) {
    assert.equal(rows.length, 10, `Job ${jobId} must have 10 rows`);
    const ranks = rows.map((r) => Number(r.rank));
    assert.deepEqual(ranks, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], `Job ${jobId} ranks must run 1 to 10`);
  }
});
