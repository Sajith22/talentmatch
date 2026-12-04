import { createHash, randomUUID } from 'node:crypto';

/**
 * Minimal client for an OpenAI-compatible chat endpoint (Groq by default) in JSON mode,
 * plus a database cache so a run that is interrupted (or hits a daily quota) resumes
 * without paying for the same judgment twice.
 */

export function isLlmEnabled() {
  return process.env.LLM_ENABLED === 'true';
}

export function llmConfig() {
  const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, LLM_REASONING_EFFORT } = process.env;
  if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) return null;
  return {
    endpoint: `${LLM_BASE_URL.trim().replace(/\/+$/, '')}/chat/completions`,
    apiKey: LLM_API_KEY,
    model: LLM_MODEL,
    reasoningEffort: LLM_REASONING_EFFORT || null
  };
}

/** Fatal for the whole run: bad key, unknown model, or a quota that will not reset soon. */
export class LlmStopError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Seconds to wait from a 429 response: Retry-After, else Groq's x-ratelimit-reset-* ("1m26.4s", "952ms"). */
export function retryDelaySeconds(headers) {
  const retryAfter = Number(headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter;
  const reset = headers.get('x-ratelimit-reset-tokens') ?? headers.get('x-ratelimit-reset-requests');
  const match = reset?.match(/^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?$/);
  if (!match) return 10;
  const [, h = 0, m = 0, s = 0, ms = 0] = match.map((part) => Number(part ?? 0));
  return h * 3600 + m * 60 + s + ms / 1000;
}

export const usage = { requests: 0, promptTokens: 0, completionTokens: 0 };

/**
 * Sends one chat request and returns the parsed JSON object that passes `validate`.
 * - 429: waits as long as the provider asks (up to `maxWaitSeconds`), then retries.
 *   A longer wait means a daily quota is spent: throws LlmStopError.
 * - 401/403/404: throws LlmStopError (configuration problem; retrying will not help).
 * - Other failures (network, 5xx, invalid JSON, validation): retried `retries` times,
 *   then throws a normal Error so the caller can record the failure for that item.
 */
export async function chatJson({ system, user, validate, retries = 1, maxWaitSeconds = 120, maxTokens = 1500 }) {
  const config = llmConfig();
  if (!config) throw new LlmStopError('LLM_BASE_URL, LLM_API_KEY and LLM_MODEL must be set when LLM_ENABLED=true.');
  let lastError;
  for (let attempt = 0; attempt <= retries; ) {
    let response;
    try {
      response = await fetch(config.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(60_000),
        body: JSON.stringify({
          model: config.model,
          temperature: 0,
          max_completion_tokens: maxTokens,
          response_format: { type: 'json_object' },
          ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
        })
      });
    } catch (error) {
      lastError = error;
      attempt++;
      await sleep(500);
      continue;
    }

    if (response.status === 429) {
      const wait = retryDelaySeconds(response.headers);
      if (wait > maxWaitSeconds) {
        throw new LlmStopError(`Rate limit: provider asks to wait ${Math.round(wait)}s (daily quota likely used up). Progress is cached; run again later.`);
      }
      console.log(`  rate limited, waiting ${wait.toFixed(1)}s`);
      await sleep(wait * 1000 + 250);
      continue; // waiting for a rate limit does not use up a retry
    }
    if ([401, 403, 404].includes(response.status)) {
      throw new LlmStopError(`LLM HTTP ${response.status}: check LLM_API_KEY and LLM_MODEL. ${(await response.text()).slice(0, 200)}`);
    }

    try {
      if (!response.ok) throw new Error(`LLM HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      const body = await response.json();
      usage.requests++;
      usage.promptTokens += body.usage?.prompt_tokens ?? 0;
      usage.completionTokens += body.usage?.completion_tokens ?? 0;
      const content = body.choices?.[0]?.message?.content?.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
      if (!content) throw new Error('Empty LLM response');
      const parsed = JSON.parse(content);
      const problem = validate(parsed);
      if (problem) throw new Error(`Invalid LLM output: ${problem}`);
      return parsed;
    } catch (error) {
      lastError = error;
      attempt++;
      if (attempt <= retries) await sleep(500);
    }
  }
  throw lastError;
}

/** Cache key: what was asked (kind, prompt version, payload) and who answered (model). */
export function cacheKey(kind, promptVersion, payload, model = llmConfig()?.model ?? '') {
  return createHash('sha256').update(JSON.stringify({ kind, promptVersion, model, payload })).digest('hex');
}

export async function readCache(db, kind, key) {
  const result = await db.query('SELECT output_json FROM llm_outputs WHERE kind = $1 AND input_hash = $2 ORDER BY created_at DESC LIMIT 1', [kind, key]);
  return result.rows[0]?.output_json ?? null;
}

export async function writeCache(db, { kind, key, jobId = null, promptVersion, output }) {
  await db.query(
    'INSERT INTO llm_outputs (id, kind, job_id, input_hash, model, prompt_version, output_json) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), kind, jobId, key, llmConfig()?.model ?? '', promptVersion, JSON.stringify(output)]
  );
}
