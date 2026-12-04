import Link from 'next/link';
import { notFound } from 'next/navigation';
import { rows } from '../../../lib/db.js';
import { Evidence, Pager, Tags, readNumber } from '../../components.jsx';

export const dynamic = 'force-dynamic';
const pageSize = 20;

export default async function Job({ params, searchParams }) {
  const { id } = await params;
  const query = await searchParams;
  const min = readNumber(query.min, 0, 100, 0);

  let job, counts, matches, page, pages;
  try {
    [job] = await rows('SELECT id, title, description, skills, expected_years, expected_years_method, expected_years_reason, match_note, matched_at FROM jobs WHERE id = $1', [id]);
    [counts] = await rows('SELECT count(*)::int AS ranked, count(*) FILTER (WHERE total_score >= $2)::int AS visible FROM matches WHERE job_id = $1', [id, min]);
    pages = Math.max(1, Math.ceil(counts.visible / pageSize));
    page = readNumber(query.page, 1, pages, 1);
    matches = await rows(`
      SELECT m.*, c.name, c.designation
      FROM matches m JOIN candidates c ON c.id = m.candidate_id
      WHERE m.job_id = $1 AND m.total_score >= $2
      ORDER BY m.rank
      LIMIT $3 OFFSET $4`, [id, min, pageSize, (page - 1) * pageSize]);
  } catch (error) {
    return <section className="panel notice error"><h1>This job could not be loaded</h1><p>{error.message}</p><Link href="/jobs">← All jobs</Link></section>;
  }
  if (!job) notFound();

  return <>
    <Link className="back" href="/jobs">← All jobs</Link>
    <p className="eyebrow">Role {id}</p>
    <h1>{job.title}</h1>
    <p className="lede">
      <strong>{job.expected_years} years of experience expected</strong>{' '}
      <span className="muted">({job.expected_years_method === 'llm' ? 'inferred by the AI agent' : 'rule estimate'}: {job.expected_years_reason})</span>
    </p>

    {counts.ranked === 0
      ? <p className="panel notice">This job has not been matched yet. Run <code>npm run match -- --job={id}</code>.</p>
      : job.match_note && <p className={`panel notice ${/failed|not run/.test(job.match_note) ? 'warn' : ''}`}>{job.match_note}</p>}

    <section className="panel">
      <h2>Required skills</h2>
      <Tags values={job.skills} />
      <details><summary>Full job description</summary><p className="raw">{job.description}</p></details>
    </section>

    <section>
      <div className="section-head">
        <div>
          <h2>Ranked candidates</h2>
          <p>{counts.visible} of {counts.ranked} candidates{min ? ` with a score of at least ${min}` : ''}</p>
        </div>
        <form>
          <label htmlFor="min">Minimum score</label>
          <input id="min" name="min" type="number" min="0" max="100" defaultValue={min} />
          <button>Apply</button>
        </form>
      </div>

      {!matches.length && counts.ranked > 0 && <p className="panel">No candidates reach this score. Try a lower minimum.</p>}

      <div className="stack">
        {matches.map((m) => <article className="panel result" key={m.candidate_id}>
          <div className="result-head">
            <div>
              <small>#{m.rank} · CV {m.candidate_id} · <span className={`badge ${m.stage}`}>{m.stage === 'agent' ? 'AI agent' : 'Rule baseline'}</span></small>
              <h3><Link href={`/candidates/${m.candidate_id}`}>{m.name}</Link></h3>
              <p>{m.designation || 'Current title unavailable'}</p>
            </div>
            <div className="score">{Number(m.total_score)}<small> / 100</small></div>
          </div>
          <div className="factors">
            <span>Skills <strong>{Number(m.skills_score)}</strong>/50</span>
            <span>Experience <strong>{Number(m.experience_score)}</strong>/30</span>
            <span>Designation <strong>{Number(m.designation_score)}</strong>/20 ({m.designation_label})</span>
            {m.stage === 'agent' && <span className="muted">Rule baseline: #{m.baseline_rank}, {Number(m.baseline_total)}</span>}
          </div>
          <p className="reason">{m.reason}</p>
          <div className="split">
            <div><h4>Matched skills</h4><Evidence evidence={m.evidence} skills={m.matched} /></div>
            <div><h4>Missing skills</h4><Tags values={m.missing} /></div>
          </div>
          {m.unverified.length > 0 && <p className="muted small">Not counted: the model claimed {m.unverified.join(', ')} but its quote was not found in the CV.</p>}
        </article>)}
      </div>
      <Pager page={page} pages={pages} query={{ min: String(min) }} />
    </section>
  </>;
}
