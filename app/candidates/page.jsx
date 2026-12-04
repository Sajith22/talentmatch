import Link from 'next/link';
import { rows } from '../../lib/db.js';
import { Pager, readNumber } from '../components.jsx';

export const dynamic = 'force-dynamic';
const pageSize = 24;

export default async function Candidates({ searchParams }) {
  const query = await searchParams;
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 120) : '';
  // Matches ID, name, title, company or any extracted skill.
  const predicate = `($1 = '' OR strpos(lower(concat_ws(' ', id, name, designation, company, array_to_string(skills, ' '))), lower($1)) > 0)`;

  let total, profiles, page, pages;
  try {
    [{ total }] = await rows(`SELECT count(*)::int AS total FROM candidates WHERE ${predicate}`, [q]);
    pages = Math.max(1, Math.ceil(total / pageSize));
    page = readNumber(query.page, 1, pages, 1);
    profiles = await rows(`
      SELECT c.id, c.name, c.designation, c.company, c.experience,
             (SELECT j.title FROM matches m JOIN jobs j ON j.id = m.job_id WHERE m.candidate_id = c.id ORDER BY m.rank, m.total_score DESC LIMIT 1) AS best_job
      FROM candidates c WHERE ${predicate}
      ORDER BY c.name, c.id::int LIMIT $2 OFFSET $3`, [q, pageSize, (page - 1) * pageSize]);
  } catch (error) {
    return <section className="panel notice error"><h1>Candidates could not be loaded</h1><p>{error.message}</p></section>;
  }

  return <>
    <p className="eyebrow">Recruitment workspace</p>
    <h1>Candidates</h1>
    <p className="lede">Search by CV ID, name, current title, company or skill. The same person can appear in several CVs; each file is its own record.</p>
    <div className="section-head">
      <p>{total} profiles{q ? ` matching “${q}”` : ''}</p>
      <form>
        <label htmlFor="q">Find a candidate</label>
        <input id="q" name="q" type="search" placeholder="e.g. 11663, Morales, Cashier" defaultValue={q} maxLength={120} />
        <button>Search</button>
      </form>
    </div>
    {profiles.length ? <div className="grid">
      {profiles.map((candidate) => <Link className="panel card" key={candidate.id} href={`/candidates/${candidate.id}`}>
        <small>CV {candidate.id}</small>
        <h2>{candidate.name}</h2>
        <p>{candidate.designation || 'Current title unavailable'}{candidate.company ? ` · ${candidate.company}` : ''}</p>
        <div className="card-footer">
          <span>{candidate.experience == null ? 'No datable history' : `${Number(candidate.experience)} yrs`}{candidate.best_job ? ` · best fit: ${candidate.best_job}` : ''}</span>
          <span aria-hidden="true">→</span>
        </div>
      </Link>)}
    </div> : <p className="panel">{q ? 'No profiles match this search.' : 'No profiles yet. Run the import.'}</p>}
    <Pager page={page} pages={pages} query={{ q }} />
  </>;
}
