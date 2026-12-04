import assert from 'node:assert/strict';
import { judgeExpectedYears, judgeMatch } from '../lib/agent.js';
import { isLlmEnabled, usage } from '../lib/llm.js';
import { cvForModel } from '../lib/parse.js';

// Live check of the configured LLM with a synthetic job and CV (2 requests).
// Uses an in-memory cache, so the database, saved matches and top10.csv are untouched.
const noCache = { query: async () => ({ rows: [] }) };
const job = { id: 'smoke', title: 'Cashier', description: 'We are seeking a Cashier to serve customers at the till.', skills: ['POS Systems Operation', 'Cash Handling', 'Forklift Certification'] };
const raw = 'Test Person\ntest@example.com\n\nEXPERIENCE\nCorner Shop\nCashier     Jan 2022 – Present\n- Operated the point-of-sale terminal and balanced the cash drawer each shift\n';

try {
  assert.ok(isLlmEnabled(), 'Set LLM_ENABLED=true in .env.');
  console.log(`Live LLM check: ${process.env.LLM_BASE_URL} (model ${process.env.LLM_MODEL})`);
  const years = await judgeExpectedYears(noCache, job, { useLlm: true });
  console.log('Expected years:', years);
  const { result } = await judgeMatch(noCache, job, { id: 'smoke', designation: 'Cashier', experience: 4 }, cvForModel(raw), years.years);
  console.log('Match:', JSON.stringify({ matched: result.matched, evidence: result.evidence, missing: result.missing, designation: result.designationLabel, total: result.total }, null, 2));
  assert.ok(result.matched.includes('POS Systems Operation'), 'expected POS to be matched from "point-of-sale terminal"');
  assert.ok(result.missing.includes('Forklift Certification'), 'expected the unsupported skill to be missing');
  console.log(`PASS (${usage.requests} requests, ${usage.promptTokens + usage.completionTokens} tokens)`);
} catch (error) {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
}
