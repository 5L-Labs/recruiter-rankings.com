import { DIMENSIONS } from '../rr8/reviews';
import type { BenchmarkReport, ReportCell } from './benchmark';

// Buyer-facing renderers. They see the report only — aggregates, cohort keys and
// published flags — so no renderer can emit a review, a name or any identifier.

const sectionOrder = { overall: 0, dimension: 1, quarter: 2 } as const;
const starLast = (a: string, b: string) => Number(a === '*') - Number(b === '*') || a.localeCompare(b);
const periodOrder = (a: string | null, b: string | null) => {
  if (a === null || b === null) return 0;
  const [qa, ya] = a.split(' '), [qb, yb] = b.split(' ');
  return Number(ya) - Number(yb) || Number(qa[1]) - Number(qb[1]);
};

function sortedCells(cells: ReportCell[]): ReportCell[] {
  return [...cells].sort((a, b) => {
    if (sectionOrder[a.key.kind] !== sectionOrder[b.key.kind]) return sectionOrder[a.key.kind] - sectionOrder[b.key.kind];
    if (starLast(a.key.region, b.key.region)) return starLast(a.key.region, b.key.region);
    if (starLast(a.key.size, b.key.size)) return starLast(a.key.size, b.key.size);
    const da = (DIMENSIONS as readonly string[]).indexOf(a.key.dimension ?? ''),
      db = (DIMENSIONS as readonly string[]).indexOf(b.key.dimension ?? '');
    if (da !== db) return (da === -1 ? 99 : da) - (db === -1 ? 99 : db);
    return periodOrder(a.key.period, b.key.period);
  });
}

const csvCell = (value: string | number | null) => {
  if (value === null) return '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function renderCsv(report: BenchmarkReport): string {
  const header = 'section,region,size,dimension,period,reviews,contributors,average,status';
  const rows = sortedCells(report.cells).map(cell => [
    cell.key.kind,
    cell.key.region,
    cell.key.size,
    cell.key.dimension,
    cell.key.period,
    cell.published ? cell.reviews : null,
    cell.published ? cell.contributors : null,
    cell.published && cell.average !== null ? cell.average.toFixed(2) : null,
    cell.published ? 'published' : 'suppressed',
  ].map(csvCell).join(','));
  return [header, ...rows].join('\n') + '\n';
}

// Dimension cells publish their average only, and multi-recruiter overall and
// quarter cells publish no distinct-contributor count (see benchmark.ts): a cell
// with a contributors value carries a single recruiter's public numbers, one
// without it carries a sum across recruiters, and a dimension cell an average.
const fmt = (cell: ReportCell | undefined) => {
  if (!cell || !cell.published || cell.average === null) return 'suppressed';
  if (cell.key.kind === 'dimension') return `avg ${cell.average.toFixed(2)}`;
  if (cell.contributors === null) return `${cell.reviews} reviews · avg ${cell.average.toFixed(2)}`;
  return `${cell.reviews} reviews · ${cell.contributors} contributors · avg ${cell.average.toFixed(2)}`;
};

function findCell(report: BenchmarkReport, kind: string, region: string, size: string, dimension: string | null = null, period: string | null = null) {
  return report.cells.find(cell => cell.key.kind === kind && cell.key.region === region
    && cell.key.size === size && cell.key.dimension === dimension && cell.key.period === period);
}

// A short buyer summary. Suppression counts are aggregate-only: which cells are
// withheld stays visible in the CSV, why never does.
export function renderSummary(report: BenchmarkReport, meta: { version: string; source?: string; sourceSha256?: string }): string {
  const lines: string[] = [];
  lines.push('# Recruiter Rankings — B2B Benchmark Sample', '');
  lines.push(`Version: ${meta.version} · generated ${report.generatedAt.slice(0, 10)}`);
  lines.push(report.frozen
    ? `**Values unchanged from version ${report.basedOn}**: some cell's review or contributor count moved by fewer than five since that version, and this report never reveals which (version-stability rule).`
    : `Values freshly computed for version ${report.basedOn}.`);
  if (meta.source) lines.push(`Source: ${meta.source}`);
  if (meta.sourceSha256) lines.push(`Source snapshot SHA-256: \`${meta.sourceSha256}\``);
  lines.push('', 'Aggregate-only sample: overall, per-dimension and quarterly scores by cohort',
    '(recruiter region × firm size), with region, size and market marginals. No review',
    'text, roster or contact data. See METHODOLOGY.md for the disclosure rules.', '');

  const market = findCell(report, 'overall', '*', '*');
  lines.push('## Market', '', `- **${fmt(market)}**`, '');

  const regionMarginals = sortedCells(report.cells.filter(cell => cell.key.kind === 'overall' && cell.key.region !== '*' && cell.key.size === '*'));
  if (regionMarginals.length) {
    lines.push('## By region', '', '| region | score |', '|---|---|');
    for (const cell of regionMarginals) lines.push(`| ${cell.key.region} | ${fmt(cell)} |`);
    lines.push('');
  }
  const sizeMarginals = sortedCells(report.cells.filter(cell => cell.key.kind === 'overall' && cell.key.region === '*' && cell.key.size !== '*'));
  if (sizeMarginals.length) {
    lines.push('## By firm size', '', '| firm size | score |', '|---|---|');
    for (const cell of sizeMarginals) lines.push(`| ${cell.key.size} | ${fmt(cell)} |`);
    lines.push('');
  }
  const cohorts = sortedCells(report.cells.filter(cell => cell.key.kind === 'overall' && cell.key.region !== '*' && cell.key.size !== '*'));
  if (cohorts.length) {
    lines.push('## By region × firm size', '', '| region | firm size | score |', '|---|---|---|');
    for (const cell of cohorts) lines.push(`| ${cell.key.region} | ${cell.key.size} | ${fmt(cell)} |`);
    lines.push('');
  }

  const marketDimensions = sortedCells(report.cells.filter(cell => cell.key.kind === 'dimension' && cell.key.region === '*' && cell.key.size === '*'));
  const publishedDimensions = marketDimensions.filter(cell => cell.published);
  if (publishedDimensions.length) {
    lines.push('## Market by dimension', '', '| dimension | score |', '|---|---|');
    for (const cell of publishedDimensions) lines.push(`| ${cell.key.dimension} | ${fmt(cell)} |`);
    lines.push('');
  }

  const quarters = sortedCells(report.cells.filter(cell => cell.key.kind === 'quarter' && cell.published));
  if (quarters.length) {
    lines.push('## Quarterly', '', '| region | firm size | quarter | score |', '|---|---|---|---|');
    for (const cell of quarters) lines.push(`| ${cell.key.region} | ${cell.key.size} | ${cell.key.period} | ${fmt(cell)} |`);
    lines.push('');
  }

  const listed = report.cells.length;
  lines.push('## Suppression', '',
    `${report.stats.suppressed} of ${listed} listed cells are withheld and ${report.stats.omittedSeries} quarterly series withheld entirely. A withheld cell spans fewer than five distinct approved contributors, or removing it keeps some pair of published cohorts from being subtracted into a below-threshold remainder. Withheld cells carry no values.`,
    '');

  lines.push('## Methodology and licensing', '',
    'Disclosure rules — the five-distinct-contributor threshold, published-component drawing, the quarterly-trends hidden-remainder rule extended to cohort overlap, and the version-stability rule — are documented in METHODOLOGY.md. Multi-recruiter cells publish review counts and averages, never distinct-contributor counts.',
    '',
    '**Licensing: owner approval required.** This is a synthetic sample. No real sale, export or distribution of benchmark data may happen until the owner approves the methodology and licensing terms.',
    '');
  return lines.join('\n');
}
