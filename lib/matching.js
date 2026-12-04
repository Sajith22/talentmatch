/**
 * Shared scoring rules (50 skills / 30 experience / 20 designation) and the
 * rule-based baseline matcher. The AI agent (lib/agent.js) reuses the same
 * point formulas; only the skill and designation judgments differ.
 */

export const WEIGHTS = { skills: 50, experience: 30, designation: 20 };
export const DESIGNATION_POINTS = { same: 20, related: 10, unrelated: 0 };

export function escapeRegex(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when `term` appears in `text` as whole tokens, case-insensitive.
 * "Java" does not match "JavaScript"; "C" does not match "C#" or "C++";
 * "C++", "C#" and "Node.js" match literally. Words of 4+ letters also match
 * their plural ("mortgage" matches "mortgages").
 */
export function matchSkillToken(text, term) {
  if (!text || !term?.trim()) return false;
  const pattern = term.trim().split(/\s+/).map((word) => {
    const escaped = escapeRegex(word);
    return /^[a-z]{4,}$/i.test(word) ? `${escaped.replace(/(?<!s)s$/i, '')}(?:s|es)?` : escaped;
  }).join('[\\s,/-]+');
  return new RegExp(`(?<![a-zA-Z0-9#+.])(?:${pattern})(?![a-zA-Z0-9#+])`, 'i').test(text);
}

// Standard industry abbreviations whose letters do not come from the skill's words.
// Kept short on purpose: anything subtler is the AI agent's job.
const ABBREVIATIONS = {
  POS: ['point of sale'],
  HVAC: ['heating, ventilation and air conditioning', 'heating, ventilation, and air conditioning'],
  BI: ['business intelligence'],
  CRM: ['customer relationship management'],
  KPI: ['key performance indicator']
};

const ACRONYM_SKIP = new Set(['a', 'an', 'the', 'and', 'as', '&']);

/** "Extract, Transform, Load" -> "ETL"; "Test of English as a Foreign Language" -> "TOEFL". */
export function initialism(skill) {
  const words = skill.replace(/\(.*?\)/g, ' ').split(/[\s,/-]+/).filter((word) => word && !ACRONYM_SKIP.has(word.toLowerCase()));
  return words.length >= 3 ? words.map((word) => word[0].toUpperCase()).join('') : null;
}

/** Terms that count as evidence for a required skill in the baseline matcher. */
export function skillTerms(skill) {
  const terms = new Set([skill]);
  const bracketed = skill.match(/\(([A-Z]{2,})\)/)?.[1];
  if (bracketed) {
    terms.add(bracketed);
    terms.add(skill.replace(/\s*\([^)]*\)/, ''));
  }
  const initials = initialism(skill);
  if (initials) terms.add(initials);
  for (const [abbreviation, expansions] of Object.entries(ABBREVIATIONS)) {
    const forms = [abbreviation, ...expansions].map((form) => form.toLowerCase());
    if (forms.some((form) => matchSkillToken(skill, form))) {
      terms.add(abbreviation);
      expansions.forEach((expansion) => terms.add(expansion));
    }
  }
  return [...terms];
}

const TITLE_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'in', 'of', 'for', 'to', 'with', 'at', 'by', 'on',
  'senior', 'sr', 'jr', 'junior', 'lead', 'principal', 'staff', 'associate', 'assistant'
]);

export function tokenizeTitle(title) {
  if (!title || typeof title !== 'string') return new Set();
  return new Set(title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter((word) => word && !TITLE_STOP_WORDS.has(word)));
}

const commonPrefix = (a, b) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

/**
 * Baseline designation label from title word overlap.
 * Words sharing a 5+ letter stem count as 0.8 of a match (housekeeper / housekeeping).
 * same: containment >= 0.6 or Jaccard >= 0.45; related: containment >= 0.25 or Jaccard >= 0.15.
 */
export function designationByOverlap(jobTitle, candidateTitle) {
  const jobWords = tokenizeTitle(jobTitle);
  const candidateWords = tokenizeTitle(candidateTitle);
  if (!jobWords.size || !candidateWords.size) return 'unrelated';
  let overlap = 0;
  for (const word of candidateWords) {
    if (jobWords.has(word)) overlap++;
    else if ([...jobWords].some((jobWord) => commonPrefix(word, jobWord) >= 5)) overlap += 0.8;
  }
  const jaccard = overlap / (jobWords.size + candidateWords.size - overlap);
  const containment = overlap / Math.min(jobWords.size, candidateWords.size);
  if (containment >= 0.6 || jaccard >= 0.45) return 'same';
  if (containment >= 0.25 || jaccard >= 0.15) return 'related';
  return 'unrelated';
}

/** Rule fallback for the job's expected years, used when the LLM is off or fails. */
export function inferExpectedYears(title = '') {
  if (/\b(director|head|vice president|vp|chief)\b/i.test(title)) return { years: 8, reason: 'Director-level title' };
  if (/\b(senior|sr|lead|principal|manager|regional)\b/i.test(title)) return { years: 5, reason: 'Senior or managerial title' };
  if (/\b(intern|junior|entry|cashier|cleaner|housekeep\w*|attendant)\b/i.test(title)) return { years: 1, reason: 'Entry-level title' };
  return { years: 3, reason: 'Mid-level professional title' };
}

const round = (value) => Math.round(value * 100) / 100;

/** Points for each factor from the three judgments. Shared by the baseline and the agent. */
export function factorScores({ matchedCount, requiredCount, years, expectedYears, designationLabel }) {
  const skillsScore = round(requiredCount ? (WEIGHTS.skills * matchedCount) / requiredCount : 0);
  const ratio = expectedYears <= 0 ? 1 : Math.min(1, Number(years ?? 0) / expectedYears);
  const experienceScore = round(WEIGHTS.experience * ratio);
  const designationScore = DESIGNATION_POINTS[designationLabel] ?? 0;
  return { skillsScore, experienceScore, designationScore, total: round(skillsScore + experienceScore + designationScore) };
}

/** One-line reason built only from verified facts, e.g. "4/5 skills (...); 6.2 yrs vs 1 expected; currently Cashier (same role)." */
export function buildReason({ matched, requiredCount, years, expectedYears, designation, designationLabel }) {
  const examples = matched.slice(0, 3).join(', ');
  const skills = `${matched.length}/${requiredCount} required skills${examples ? ` (${examples}${matched.length > 3 ? ', …' : ''})` : ''}`;
  const experience = years == null ? 'no datable work history' : `${Number(years)} yrs documented vs ${expectedYears} expected`;
  const role = designation ? `currently ${designation} (${designationLabel === 'unrelated' ? 'unrelated' : designationLabel} role)` : 'current title unavailable';
  return `${skills}; ${experience}; ${role}.`;
}

/**
 * Baseline: rule-based score for one pair. `lines` are the CV lines to search
 * (see cvForModel). Returns the same shape as the agent result.
 */
export function baselineScore(job, candidate, lines, expectedYears) {
  const evidence = {};
  for (const skill of job.skills) {
    const terms = skillTerms(skill);
    const line = lines.find((text) => terms.some((term) => matchSkillToken(text, term)));
    if (line) evidence[skill] = line.length > 160 ? `${line.slice(0, 157)}…` : line;
  }
  const matched = job.skills.filter((skill) => skill in evidence);
  const designationLabel = designationByOverlap(job.title, candidate.designation);
  const scores = factorScores({
    matchedCount: matched.length,
    requiredCount: job.skills.length,
    years: candidate.experience,
    expectedYears,
    designationLabel
  });
  return {
    ...scores,
    matched,
    missing: job.skills.filter((skill) => !(skill in evidence)),
    evidence,
    designationLabel,
    reason: buildReason({ matched, requiredCount: job.skills.length, years: candidate.experience, expectedYears, designation: candidate.designation, designationLabel })
  };
}

/** Order: total, then skills score, then shortlist relevance (BM25), then lower numeric candidate ID. */
export function byScore(a, b) {
  return b.total - a.total || b.skillsScore - a.skillsScore ||
    (b.shortlistScore ?? 0) - (a.shortlistScore ?? 0) || Number(a.candidateId) - Number(b.candidateId);
}
