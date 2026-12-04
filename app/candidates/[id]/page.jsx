import Link from 'next/link';
import { notFound } from 'next/navigation';
import { rows } from '../../../lib/db.js';
import { Evidence, Tags } from '../../components.jsx';

export const dynamic = 'force-dynamic';

export default async function Candidate({ params }) {
  const { id } = await params;
  let candidate, jobs;
  try {
    [candidate] = await rows('SELECT id, name, email, phone, designation, company, experience, skills, raw, history FROM candidates WHERE id = $1', [id]);
    jobs = await rows(`
      SELECT j.id, j.title, j.expected_years, m.rank, m.stage, m.total_score, m.skills_score, m.experience_score, m.designation_score,
             m.matched, m.evidence, m.reason
      FROM matches m JOIN jobs j ON j.id = m.job_id
      WHERE m.candidate_id = $1
      ORDER BY m.total_score DESC, m.rank`, [id]);
  } catch (error) {
    return <section className="panel notice error"><h1>This candidate could not be loaded</h1><p>{error.message}</p><Link href="/candidates">← All candidates</Link></section>;
  }
  if (!candidate) notFound();

  const fields = [
    ['Current title', candidate.designation],
    ['Current company', candidate.company],
    ['Total experience', candidate.experience == null ? null : `${Number(candidate.experience)} years (overlapping roles counted once)`],
    ['Email', candidate.email],
    ['Phone', candidate.phone]
  ];

  return <>
    <Link className="back" href="/candidates">← All candidates</Link>
    <p className="eyebrow">Candidate · CV {id}</p>
    <h1>{candidate.name}</h1>

    <div className="split profile">
      <section className="panel">
        <h2>Extracted profile</h2>
        <dl>{fields.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value || <span className="muted">Not in CV</span>}</dd></div>)}</dl>
        <h4>Skills section</h4>
        <Tags values={candidate.skills} />
        {candidate.history.length > 0 && <>
          <h4>Work history</h4>
          <ul className="history">{candidate.history.map((role, index) => <li key={index}><strong>{role.title}</strong>{role.company ? `, ${role.company}` : ''} <span className="muted">· {role.dates}</span></li>)}</ul>
        </>}
      </section>

      <section className="panel">
        <h2>Best-matching jobs</h2>
        {jobs.length ? <ol className="ranked-jobs">
          {jobs.map((job) => <li key={job.id}>
            <div className="result-head">
              <Link href={`/jobs/${job.id}`}><strong>{job.title}</strong></Link>
              <span className="score small-score">{Number(job.total_score)}<small> / 100</small></span>
            </div>
            <small>Rank #{job.rank} · <span className={`badge ${job.stage}`}>{job.stage === 'agent' ? 'AI agent' : 'Rule baseline'}</span> · skills {Number(job.skills_score)} · experience {Number(job.experience_score)} · designation {Number(job.designation_score)}</small>
            <p className="reason">{job.reason}</p>
            {job.stage === 'agent' && job.matched.length > 0 && <details><summary>Evidence</summary><Evidence skills={job.matched} evidence={job.evidence} /></details>}
          </li>)}
        </ol> : <p className="muted">Matching has not run yet.</p>}
      </section>
    </div>

    <section className="panel">
      <h2>Original CV</h2>
      <pre className="raw">{candidate.raw}</pre>
    </section>
  </>;
}
