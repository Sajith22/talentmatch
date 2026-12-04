import { mkdir, writeFile, rename } from 'node:fs/promises';
import { stringify } from 'csv-stringify/sync';
import { close, db, ensureSchema, rows, transaction } from '../lib/db.js';
import { cvForModel } from '../lib/parse.js';
import { baselineScore, byScore } from '../lib/matching.js';
import { buildIndexes, shortlist } from '../lib/shortlist.js';
import { judgeExpectedYears, judgeMatch } from '../lib/agent.js';
import { isLlmEnabled, LlmStopError, usage } from '../lib/llm.js';

/**
 * Re-runs matching: npm run match            (all jobs)
 *                   npm run match -- --job=44719   (one job)
 *
 * For each job: expected years (agent) -> baseline score for every CV -> shortlist
 * (BM25) -> agent score for the shortlist -> ranking. Results for all processed jobs are
 * saved in one transaction, then results/top10.csv is rebuilt from the database.
 */

const SHORTLIST_SIZE = Number(process.env.SHORTLIST_SIZE || 30);
const onlyJob = process.argv.find((arg) => arg.startsWith('--job='))?.slice(6);
const useLlm = isLlmEnabled();

try {
  await ensureSchema();
  const database = await db();
  const jobs = await rows(`SELECT id, title, description, skills FROM jobs ${onlyJob ? 'WHERE id = $1' : ''} ORDER BY id`, onlyJob ? [onlyJob] : []);
  const candidates = await rows('SELECT id, designation, experience, raw FROM candidates');
  if (!jobs.length || !candidates.length) throw new Error(onlyJob ? `Job ${onlyJob} not found.` : 'Import jobs and candidates first.');
  for (const candidate of candidates) {
    candidate.experience = candidate.experience == null ? null : Number(candidate.experience);
    candidate.cv = cvForModel(candidate.raw);
    candidate.lines = candidate.cv.split('\n');
  }
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const indexes = buildIndexes(candidates.map(({ id, cv, designation }) => ({ id, text: cv, designation })));

  console.log(useLlm ? `Agent on: ${process.env.LLM_MODEL}, shortlist ${SHORTLIST_SIZE} per job.` : 'LLM_ENABLED is not true: rule baseline only.');
  const outcomes = [];

  for (const job of jobs) {
    let expected;
    try {
      expected = await judgeExpectedYears(database, job, { useLlm });
    } catch (error) {
      if (error instanceof LlmStopError) throw error;
      expected = { ...(await judgeExpectedYears(database, job, { useLlm: false })), reason: `Rule fallback (LLM failed: ${error.message})` };
    }

    const baseline = candidates.map((candidate) => ({ candidateId: candidate.id, ...baselineScore(job, candidate, candidate.lines, expected.years) })).sort(byScore);
    const baselineRank = new Map(baseline.map((result, index) => [result.candidateId, { rank: index + 1, total: result.total }]));

    const picked = useLlm ? shortlist(indexes, job, SHORTLIST_SIZE) : [];
    const agentResults = [];
    let cached = 0;
    const failures = [];
    for (const { id, score } of picked) {
      try {
        const outcome = await judgeMatch(database, job, byId.get(id), byId.get(id).cv, expected.years);
        cached += outcome.cached ? 1 : 0;
        agentResults.push({ candidateId: id, shortlistScore: score, stage: 'agent', ...outcome.result });
      } catch (error) {
        if (error instanceof LlmStopError) throw error;
        failures.push(id);
        console.warn(`  ${job.id}/${id}: ${error.message}; using the rule score`);
      }
      process.stdout.write(`\r${job.id} ${job.title}: agent ${agentResults.length + failures.length}/${picked.length}`);
    }

    // Shortlisted candidates (agent-scored) rank first, the rest follow in baseline order.
    const scoredIds = new Set(agentResults.map((result) => result.candidateId));
    const shortlistScores = new Map(picked.map(({ id, score }) => [id, score]));
    const ranked = [
      ...agentResults.sort(byScore),
      ...baseline.filter((result) => !scoredIds.has(result.candidateId)).map((result) => ({ ...result, stage: 'baseline', unverified: [], shortlistScore: shortlistScores.get(result.candidateId) ?? null }))
    ].map((result, index) => ({ ...result, rank: index + 1, baseline: baselineRank.get(result.candidateId) }));

    const note = !useLlm
      ? 'AI agent not run (LLM disabled): every candidate is scored by the rule baseline.'
      : `AI agent scored the top ${agentResults.length} shortlisted CVs; the other ${ranked.length - agentResults.length} are ranked by the rule baseline.` +
        (failures.length ? ` ${failures.length} LLM call(s) failed and fell back to rules.` : '');
    outcomes.push({ job, expected, ranked, note });
    process.stdout.write(`\r${job.id} ${job.title}: expected ${expected.years}y (${expected.method}); ${agentResults.length} agent-scored (${cached} cached)${failures.length ? `, ${failures.length} failed` : ''}; top ${ranked[0].total}\n`);
  }

  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(141)');
    await client.query('DELETE FROM matches WHERE job_id = ANY($1)', [outcomes.map(({ job }) => job.id)]);
    for (const { job, expected, ranked, note } of outcomes) {
      await client.query(
        'UPDATE jobs SET expected_years = $2, expected_years_method = $3, expected_years_reason = $4, match_note = $5, matched_at = NOW() WHERE id = $1',
        [job.id, expected.years, expected.method, expected.reason, note]
      );
      for (let offset = 0; offset < ranked.length; offset += 100) {
        const batch = ranked.slice(offset, offset + 100);
        const columns = ['job_id', 'candidate_id', 'rank', 'stage', 'total_score', 'skills_score', 'experience_score', 'designation_score',
          'designation_label', 'matched', 'missing', 'evidence', 'unverified', 'reason', 'shortlist_score', 'baseline_total', 'baseline_rank'];
        const values = batch.flatMap((m) => [job.id, m.candidateId, m.rank, m.stage, m.total, m.skillsScore, m.experienceScore, m.designationScore,
          m.designationLabel, m.matched, m.missing, JSON.stringify(m.evidence), m.unverified, m.reason, m.shortlistScore, m.baseline.total, m.baseline.rank]);
        const placeholders = batch.map((_, row) => `(${columns.map((_, col) => `$${row * columns.length + col + 1}`).join(',')})`);
        await client.query(`INSERT INTO matches (${columns.join(',')}) VALUES ${placeholders.join(',')}`, values);
      }
    }
  });

  // Rebuilt from the database so a single-job re-run still produces a complete file.
  const top10 = await rows(`
    SELECT job_id, rank, candidate_id, total_score, skills_score, experience_score, designation_score, reason
    FROM matches WHERE rank <= 10 ORDER BY job_id, rank`);
  const csv = stringify(top10.map((row) => ({ ...row, total_score: Number(row.total_score), skills_score: Number(row.skills_score), experience_score: Number(row.experience_score), designation_score: Number(row.designation_score) })), {
    header: true,
    columns: ['job_id', 'rank', 'candidate_id', 'total_score', 'skills_score', 'experience_score', 'designation_score', 'reason']
  });
  await mkdir('results', { recursive: true });
  await writeFile('results/.top10.tmp', csv);
  await rename('results/.top10.tmp', 'results/top10.csv');

  console.log(`Saved ${outcomes.reduce((sum, { ranked }) => sum + ranked.length, 0)} ranked pairs for ${outcomes.length} job(s); wrote results/top10.csv (${top10.length} rows).`);
  if (usage.requests) console.log(`LLM usage this run: ${usage.requests} requests, ${usage.promptTokens} prompt + ${usage.completionTokens} completion tokens.`);
} catch (error) {
  if (error instanceof LlmStopError) {
    console.error(`\nStopped: ${error.message}\nNothing was saved; judgments made so far are cached. LLM usage: ${usage.requests} requests, ${usage.promptTokens + usage.completionTokens} tokens.`);
    process.exitCode = 2;
  } else {
    throw error;
  }
} finally {
  await close();
}
