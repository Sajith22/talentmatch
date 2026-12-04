/**
 * Stage 1: a fast, cheap shortlist. BM25 ranks every CV against a query made of
 * the job title and its required skills; only the top K go to the LLM agent.
 */

const STOP_WORDS = new Set(('a an and are as at be by for from has have in is it its of on or that the to was were will with ' +
  'our we you your their they this these those such using use used including within across').split(' '));

/** Lowercase word tokens with a light suffix stem, so "restocked", "restocking" and "restock" agree. */
export function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9+#]*/g) ?? [])
    .filter((word) => !STOP_WORDS.has(word))
    .map((word) => (word.length > 5 ? word.replace(/(?:ing|ed|es|s)$/, '') : word));
}

export function buildIndex(documents) {
  const docs = documents.map(({ id, text }) => {
    const terms = tokenize(text);
    const counts = new Map();
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { id, length: terms.length, counts };
  });
  const documentFrequency = new Map();
  for (const doc of docs) for (const term of doc.counts.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docs.length);
  return { docs, documentFrequency, averageLength };
}

/** Okapi BM25 with the usual k1 = 1.2, b = 0.75. Returns [{ id, score }] best first. */
export function rank(index, query, { k1 = 1.2, b = 0.75 } = {}) {
  const terms = [...new Set(tokenize(query))];
  const total = index.docs.length;
  const idf = new Map(terms.map((term) => {
    const df = index.documentFrequency.get(term) ?? 0;
    return [term, Math.log(1 + (total - df + 0.5) / (df + 0.5))];
  }));
  return index.docs
    .map((doc) => {
      let score = 0;
      for (const term of terms) {
        const tf = doc.counts.get(term) ?? 0;
        if (tf) score += idf.get(term) * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / index.averageLength)));
      }
      return { id: doc.id, score: Math.round(score * 1000) / 1000 };
    })
    .sort((a, b) => b.score - a.score || Number(a.id) - Number(b.id));
}

export function jobQuery(job) {
  return [job.title, ...job.skills].join('\n');
}

/**
 * Shortlist for one job: CV relevance (BM25 of title + skills over the CV text) plus
 * title relevance (BM25 of the job title over current titles), each scaled to 0–1 and
 * added. Without the title half, a plain "Paralegal" CV can lose to CVs that merely
 * mention many of the job's privacy terms.
 */
export function shortlist(indexes, job, size) {
  const content = rank(indexes.cv, jobQuery(job));
  const titles = new Map(rank(indexes.title, job.title).map(({ id, score }) => [id, score]));
  const maxContent = content[0]?.score || 1;
  const maxTitle = Math.max(...titles.values()) || 1;
  return content
    .map(({ id, score }) => ({ id, score: Math.round((score / maxContent + (titles.get(id) ?? 0) / maxTitle) * 1000) / 1000 }))
    .sort((a, b) => b.score - a.score || Number(a.id) - Number(b.id))
    .slice(0, size);
}

export function buildIndexes(candidates) {
  return {
    cv: buildIndex(candidates.map(({ id, text }) => ({ id, text }))),
    title: buildIndex(candidates.map(({ id, designation }) => ({ id, text: designation ?? '' })))
  };
}
