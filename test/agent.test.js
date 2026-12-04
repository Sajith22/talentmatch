import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeExpectedYears, judgeMatch, quoteInCv, scoreFromJudgment, validateMatch } from '../lib/agent.js';
import { chatJson, LlmStopError, retryDelaySeconds } from '../lib/llm.js';
import { cvForModel } from '../lib/parse.js';

const envNames = ['LLM_ENABLED', 'LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'LLM_REASONING_EFFORT'];
let savedEnv;
let savedFetch;
test.beforeEach(() => {
  savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  savedFetch = globalThis.fetch;
  Object.assign(process.env, { LLM_ENABLED: 'true', LLM_BASE_URL: 'https://api.example.test/openai/v1//', LLM_API_KEY: 'test-key', LLM_MODEL: 'test-model' });
  delete process.env.LLM_REASONING_EFFORT;
});
test.afterEach(() => {
  globalThis.fetch = savedFetch;
  for (const name of envNames) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

const reply = (data, status = 200, headers = {}) => new Response(
  JSON.stringify({ choices: [{ message: { content: typeof data === 'string' ? data : JSON.stringify(data) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
  { status, headers }
);

/** Stand-in for the llm_outputs table: enough of db.query for readCache/writeCache. */
function memoryDb() {
  const store = new Map();
  return {
    store,
    async query(sql, values) {
      if (sql.startsWith('SELECT')) return { rows: store.has(values.join('|')) ? [{ output_json: store.get(values.join('|')) }] : [] };
      store.set(`${values[1]}|${values[3]}`, JSON.parse(values[6]));
      return { rows: [] };
    }
  };
}

const job = { id: '44719', title: 'Cashier', description: 'We are seeking a Cashier.', skills: ['POS Systems Operation', 'Shelf Restocking', 'Cash Handling'] };
const raw = 'Ana Silva\nana@example.com | +56 9 8743 2156\n\nEXPERIENCE\nShop Ltd\nCashier          June 2022 – Present\n• Operated point-of-sale systems for 150 customers daily\n• Restocked shelves overnight\n';
const candidate = { id: '11663', designation: 'Cashier', experience: 4.5 };
const cv = cvForModel(raw);

test('quotes are checked against the CV, ignoring case, dashes, bullets and spacing', () => {
  assert.ok(quoteInCv('operated POINT-OF-SALE systems', cv));
  assert.ok(quoteInCv('Cashier June 2022 - Present', cv), 'en dash in the CV, hyphen in the quote');
  assert.ok(quoteInCv('Operated point-of-sale systems … 150 customers daily', cv), 'ellipsis joins exact fragments');
  assert.equal(quoteInCv('handled cash and balanced the drawer', cv), false, 'invented quote');
  assert.equal(quoteInCv('', cv), false);
  assert.equal(quoteInCv('..', cv), false);
});

test('validation requires every required skill exactly once and a known designation label', () => {
  const skills = job.skills.map((skill) => ({ skill, shown: false, quote: '' }));
  assert.equal(validateMatch({ skills, designation: 'same' }, job.skills), null);
  assert.equal(validateMatch({ skills: [{ ...skills[0], skill: ' pos systems operation ' }, ...skills.slice(1)], designation: 'same' }, job.skills), null, 'case and spacing are tolerated');
  assert.match(validateMatch({ skills: skills.slice(1), designation: 'same' }, job.skills), /exactly once/);
  assert.match(validateMatch({ skills: [...skills, skills[0]], designation: 'same' }, job.skills), /exactly once/);
  assert.match(validateMatch({ skills: [...skills.slice(1), { skill: 'Juggling', shown: true, quote: 'x' }], designation: 'same' }, job.skills), /exactly once/);
  assert.match(validateMatch({ skills: skills.map((item) => ({ ...item, shown: 'yes' })), designation: 'same' }, job.skills), /boolean/);
  assert.match(validateMatch({ skills, designation: 'identical' }, job.skills), /designation/);
});

test('a skill counts only with a verified quote; the code, not the model, computes 50/30/20', () => {
  const judgment = {
    skills: [
      { skill: 'POS Systems Operation', shown: true, quote: 'Operated point-of-sale systems' },
      { skill: 'Shelf Restocking', shown: true, quote: 'Restocked shelves' },
      { skill: 'Cash Handling', shown: true, quote: 'Balanced the cash drawer' } // not in the CV
    ],
    designation: 'same'
  };
  const result = scoreFromJudgment(job, candidate, cv, 1, judgment);
  assert.deepEqual(result.matched, ['POS Systems Operation', 'Shelf Restocking']);
  assert.deepEqual(result.missing, ['Cash Handling']);
  assert.deepEqual(result.unverified, ['Cash Handling']);
  assert.deepEqual([result.skillsScore, result.experienceScore, result.designationScore, result.total], [33.33, 30, 20, 83.33]);
  assert.equal(result.reason, '2/3 required skills (POS Systems Operation, Shelf Restocking); 4.5 yrs documented vs 1 expected; currently Cashier (same role).');

  const noTitle = scoreFromJudgment(job, { ...candidate, designation: null }, cv, 1, judgment);
  assert.equal(noTitle.designationScore, 0, 'no current title means no designation points');
});

test('the request is JSON mode, sends only the redacted CV, and the judgment is cached', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return reply({ skills: job.skills.map((skill) => ({ skill, shown: skill !== 'Cash Handling', quote: skill === 'POS Systems Operation' ? 'point-of-sale systems' : 'Restocked shelves' })), designation: 'same' });
  };
  const db = memoryDb();
  const first = await judgeMatch(db, job, candidate, cv, 1);
  assert.equal(first.cached, false);
  assert.equal(first.result.total, 83.33);

  const [{ url, init, body }] = requests;
  assert.equal(url, 'https://api.example.test/openai/v1/chat/completions');
  assert.equal(init.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.model, 'test-model');
  assert.equal(body.temperature, 0);
  const sent = body.messages[1].content;
  for (const secret of ['Ana Silva', 'ana@example.com', '8743', '11663']) assert.ok(!sent.includes(secret), `${secret} must not be sent`);
  assert.ok(sent.includes('Operated point-of-sale systems'));

  const second = await judgeMatch(db, job, candidate, cv, 1);
  assert.equal(second.cached, true);
  assert.equal(requests.length, 1, 'cache hit makes no request');
  assert.deepEqual(second.result, first.result);
});

test('invalid output is retried once, then the error is raised for that pair', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply('not json'); };
  await assert.rejects(chatJson({ system: 's', user: 'u', validate: () => null }), /JSON/);
  assert.equal(calls, 2);

  calls = 0;
  const outputs = [{ wrong: true }, { expected_years: 2, reason: 'Entry level.' }];
  globalThis.fetch = async () => reply(outputs[calls++]);
  const result = await chatJson({ system: 's', user: 'u', validate: (data) => (data.expected_years == null ? 'missing' : null) });
  assert.equal(result.expected_years, 2);
});

test('rate limits are waited out; a long wait or a bad key stops the run', async () => {
  let calls = 0;
  globalThis.fetch = async () => (calls++ === 0 ? new Response('slow down', { status: 429, headers: { 'retry-after': '0.01' } }) : reply({ ok: true }));
  assert.deepEqual(await chatJson({ system: 's', user: 'u', validate: () => null, retries: 0 }), { ok: true });
  assert.equal(calls, 2, 'the 429 does not use up the only attempt');

  globalThis.fetch = async () => new Response('quota', { status: 429, headers: { 'retry-after': '3600' } });
  await assert.rejects(chatJson({ system: 's', user: 'u', validate: () => null }), LlmStopError);

  globalThis.fetch = async () => new Response('bad key', { status: 401 });
  await assert.rejects(chatJson({ system: 's', user: 'u', validate: () => null }), LlmStopError);

  delete process.env.LLM_API_KEY;
  globalThis.fetch = async () => assert.fail('must not call the API without configuration');
  await assert.rejects(chatJson({ system: 's', user: 'u', validate: () => null }), LlmStopError);
});

test('Groq reset headers are parsed into seconds', () => {
  const headers = (entries) => new Headers(entries);
  assert.equal(retryDelaySeconds(headers({ 'retry-after': '7' })), 7);
  assert.equal(retryDelaySeconds(headers({ 'x-ratelimit-reset-tokens': '952ms' })), 0.952);
  assert.equal(retryDelaySeconds(headers({ 'x-ratelimit-reset-tokens': '1m26.4s' })), 86.4);
  assert.equal(retryDelaySeconds(headers({ 'x-ratelimit-reset-requests': '2h0m0s' })), 7200);
});

test('expected years: the LLM judgment is validated and cached; with the LLM off the rule is used', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply({ expected_years: 8, reason: 'Director-level sales leadership.' }); };
  const db = memoryDb();
  const director = { id: '39060', title: 'Sales Director, ProductFE', description: 'Lead the sales team.' };
  assert.deepEqual(await judgeExpectedYears(db, director, { useLlm: true }), { years: 8, reason: 'Director-level sales leadership.', method: 'llm' });
  await judgeExpectedYears(db, director, { useLlm: true });
  assert.equal(calls, 1);

  globalThis.fetch = async () => assert.fail('no API call when the LLM is off');
  assert.deepEqual(await judgeExpectedYears(db, { title: 'Cashier' }, { useLlm: false }), { years: 1, reason: 'Entry-level title', method: 'rule' });
});
