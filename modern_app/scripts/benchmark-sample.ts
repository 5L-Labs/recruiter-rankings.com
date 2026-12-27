#!/usr/bin/env tsx
// RR-12: generate the disclosure-safe B2B benchmark sample (CSV + markdown summary)
// from the current database. Run from modern_app/:
//
//   DATABASE_URL=postgres://... npm run benchmark-sample -- \
//     --out benchmarks/sample --version 2026-12-20 --previous benchmarks/sample/rr12-benchmark-state.json
//
// --previous points at the state file an earlier run wrote. The state is
// seller-side bookkeeping (it holds true counts for suppressed cells) and is
// never a deliverable: it must not be shipped, sold or committed.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { benchmarkReport, type BenchmarkState } from '../benchmarks/benchmark';
import { renderCsv, renderSummary } from '../benchmarks/render';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 ? process.argv[index + 1] : undefined;
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must point at a disposable database');
  const out = arg('out') ?? path.join('benchmarks', 'sample');
  const version = arg('version') ?? new Date().toISOString().slice(0, 10);
  let previous: BenchmarkState | null = null;
  const previousPath = arg('previous');
  if (previousPath) {
    previous = JSON.parse(await readFile(previousPath, 'utf8')) as BenchmarkState;
    if (previous.lastFresh?.version) console.log(`previous state: version ${previous.version} (last fresh ${previous.lastFresh.version})`);
  }

  const { report, state } = await benchmarkReport(previous, version);
  await mkdir(out, { recursive: true });
  const csv = renderCsv(report);
  const summary = renderSummary(report, {
    version,
    source: arg('source'),
    sourceSha256: arg('source-sha256'),
  });
  await writeFile(path.join(out, 'rr12-benchmark-sample.csv'), csv);
  await writeFile(path.join(out, 'rr12-benchmark-summary.md'), summary);
  await writeFile(path.join(out, 'rr12-benchmark-state.json'), `${JSON.stringify(state, null, 2)}\n`);

  console.log(`version ${version}: ${report.frozen ? `frozen, values from ${report.basedOn}` : 'fresh'} — ` +
    `${report.stats.published} published cells, ${report.stats.suppressed} suppressed, ${report.stats.omittedSeries} quarterly series withheld`);
  console.log(`wrote ${path.join(out, 'rr12-benchmark-sample.csv')}, rr12-benchmark-summary.md, rr12-benchmark-state.json (internal; do not distribute)`);
}

main().catch(error => {
  console.error(`benchmark-sample: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
