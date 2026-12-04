import Link from 'next/link';
import { rows } from '../../lib/db.js';

export const dynamic = 'force-dynamic';

export default async function Jobs() {
  let jobs;
  try {
    jobs = await rows(`
      SELECT j.id, j.title, j.expected_years, j.expected_years_method, cardinality(j.skills) AS skill_count,
             count(m.candidate_id)::int AS ranked,
             count(m.candidate_id) FILTER (WHERE m.stage = 'agent')::int AS agent_scored,
             max(m.total_score) AS best
      FROM jobs j
      LEFT JOIN matches m ON m.job_id = j.id
      GROUP BY j.id
      ORDER BY j.id`);
  } catch (error) {
    return <section className="panel notice error"><h1>Jobs could not be loaded</h1><p>{error.message}</p><p>Check DATABASE_URL and run the import.</p></section>;
  }

  return <>
    <p className="eyebrow">Recruitment workspace</p>
    <h1>Jobs</h1>
    <p className="lede">Open a role to see every candidate ranked by fit, with the CV evidence behind each score.</p>
    <div className="stats"><strong>{jobs.length} roles</strong><span>{jobs.filter((job) => job.ranked > 0).length} matched</span></div>
    {jobs.length ? <div className="grid">
      {jobs.map((job) => <Link className="panel card" href={`/jobs/${job.id}`} key={job.id}>
        <small>ROLE {job.id}</small>
        <h2>{job.title}</h2>
        <p>{job.skill_count} required skills · {job.expected_years} yrs expected ({job.expected_years_method === 'llm' ? 'AI-inferred' : 'rule'})</p>
        <div className="card-footer">
          <span>{job.ranked > 0 ? `Best ${Number(job.best)}/100 · ${job.agent_scored} scored by the agent` : 'Not matched yet'}</span>
          <span aria-hidden="true">→</span>
        </div>
      </Link>)}
    </div> : <p className="panel">No jobs yet. Run <code>npm run import -- path/to/Data</code>.</p>}
  </>;
}
