import Link from 'next/link';
import { appAuthStatus, resolveAppSession, isAppOwnerModerator } from '../../../app-auth';
import { recentBatches, batchReport } from '../../../moderation';
import { COLUMNS, MAX_ROWS } from '../../../../reviews/bulk';
import { importCsvAction, approveBatchAction } from '../../../actions';
import { canonical } from '../../origin';
import { bannerText } from '../../../banners';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Bulk import · Synthetic Workflow Demo', robots: { index: false, follow: false }, alternates: { canonical: canonical('/moderate/bulk') } };

const formatDate = (value: Date) => value.toISOString().slice(0, 16).replace('T', ' ');

// RR-18: moderator-only bulk import of synthetic reviews. Validated row by row, imported
// rows land pending, rejected rows are reported with their line numbers, and re-uploading
// the same file is a no-op.
export default async function Bulk({ searchParams }: { searchParams: Promise<{ batch?: string; error?: string }> }) {
  const query = await searchParams;
  const auth = appAuthStatus();
  const user = await resolveAppSession();
  if (!user || !(await isAppOwnerModerator(user))) return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <section className="panel"><div className="eyebrow muted">Bulk import</div>
      <h2>Owner moderation only</h2>
      <p className="hint">{auth.clerk
        ? <>Sign in with the one configured owner Clerk account to bulk-import synthetic reviews.</>
        : <><Link href="/signin">Owner sign-in</Link> is required to bulk-import synthetic reviews.</>}</p></section>
  </main>;

  const batches = await recentBatches();
  const batchId = query.batch && /^[1-9]\d*$/.test(query.batch) ? Number(query.batch) : null;
  const report = batchId ? await batchReport(batchId) : null;

  return <main className="profile">
    <Link className="back" href="/moderate">← &nbsp; Back to moderation</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <div className="split">
      <section className="panel">
        <div className="eyebrow muted">Bulk import · synthetic</div>
        <h2>Upload a CSV of synthetic reviews</h2>
        <p className="hint">
          Every row is validated before anything is stored: accepted rows land pending with the same rules as manual submissions, rejected rows are reported with line numbers and are not imported, and uploading the exact same file twice is a no-op. Up to {MAX_ROWS} rows, 1 MB.
        </p>
        <p className="hint">The CSV header must be exactly, in order:<br/><code style={{ fontSize: 11 }}>{COLUMNS.join(', ')}</code></p>
        <form action={importCsvAction}>
          <div className="field">
            <label htmlFor="csv">CSV file</label>
            <input id="csv" name="csv" type="file" accept=".csv,text/csv" required/>
          </div>
          <button className="button-primary" type="submit">Validate and import</button>
        </form>
        <p className="hint" style={{ marginTop: 14 }}>
          No file handy? <a href="/sample-bulk.csv" download>Download the sample CSV</a> (valid rows plus a few deliberate rejects).
        </p>
        {report?.batch && <div className="report-rejects">
          <h3>Batch #{report.batch.batchId} · {report.batch.acceptedCount} accepted, {report.batch.rejectedCount} rejected</h3>
          {report.batch.rejectedCount > 0 && <div className="table-scroll sm"><table className="queue">
            <thead><tr><th>CSV line</th><th>Reason it was rejected</th></tr></thead>
            <tbody>{report.rejectedRows.map(row => <tr key={row.line}>
              <td className="num">{row.line}</td>
              <td className="reason">{row.reason}</td>
            </tr>)}</tbody>
          </table></div>}
          {report.rejectedRows.length === 0 && <p className="empty">Nothing was rejected in this batch.</p>}
          {report.lastApproval && <div className="report-rejects" style={{ marginTop: 14 }}>
            <h3>Last approval run · {report.lastApproval.approved} approved, {report.lastApproval.skipped.length} skipped</h3>
            {report.lastApproval.skipped.length > 0 && <div className="table-scroll sm"><table className="queue">
              <thead><tr><th>Review</th><th>Reason it was skipped</th></tr></thead>
              <tbody>{report.lastApproval.skipped.map(row => <tr key={row.reviewId}>
                <td className="num">#{row.reviewId}</td>
                <td className="reason">{row.reason}</td>
              </tr>)}</tbody>
            </table></div>}
            {report.lastApproval.skipped.length === 0 && <p className="empty">Every pending review in the batch was approved.</p>}
          </div>}
          {report.pendingFromBatch > 0 && <form action={approveBatchAction} style={{ marginTop: 14 }}>
            <input type="hidden" name="batchId" value={report.batch.batchId}/>
            <button className="button-primary" type="submit">Approve all {report.pendingFromBatch} pending from this batch</button>
          </form>}
          {report.pendingFromBatch === 0 && <p className="hint" style={{ marginTop: 10 }}>No pending reviews left from this batch.</p>}
        </div>}
      </section>
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">History</div>
          <h2>Recent batches</h2>
          {batches.length === 0 && <p className="empty">No imports yet.</p>}
          <div className="table-scroll sm"><table className="queue">
            <tbody>{batches.map(batch => <tr key={batch.batchId}>
              <td><b>#{batch.batchId}</b> {batch.filename}
                <div style={{ color: 'var(--ink-3)' }}>{formatDate(batch.importedAt)} · {batch.acceptedCount} accepted, {batch.rejectedCount} rejected</div></td>
              <td><Link className="badge" href={`/moderate/bulk?batch=${batch.batchId}`}>Report</Link></td>
            </tr>)}</tbody>
          </table></div>
        </section>
      </div>
    </div>
  </main>;
}
