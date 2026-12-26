// RR-33 fix 3: pg-url-env.sh decomposes DATABASE_URL into the libpq connection
// environment variables so the shell tools (backup.sh, restore.sh, db-setup.sh)
// never pass the connection URL — which can carry a password — as a process
// argument, where any local user can read it. This pins the parser: the exact
// assignments for the URL shapes the tools accept, shell-safe quoting for
// hostile component values (proven by eval-ing the output in a real shell),
// and a loud, URL-free refusal for every URL shape it does not fully understand.
import { execFile } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const script = join(dirname(fileURLToPath(import.meta.url)), 'pg-url-env.sh');

const parse = (databaseUrl: string) =>
  run('bash', [script, 'unit'], { env: { ...process.env, DATABASE_URL: databaseUrl } }).then(result => result.stdout);

const parseFail = (databaseUrl: string) =>
  run('bash', [script, 'unit'], { env: { ...process.env, DATABASE_URL: databaseUrl } })
    .then(
      () => { throw new Error('pg-url-env.sh unexpectedly succeeded'); },
      error => error as NodeJS.ErrnoException & { code?: unknown; stderr?: string },
    );

it('decomposes a full URL into exactly the libpq variables libpq reads', async () => {
  expect(await parse('postgres://alice:hunter2secret@db.example.com:5433/rr20_demo?sslmode=require')).toBe([
    "export PGUSER='alice'",
    "export PGPASSWORD='hunter2secret'",
    "export PGHOST='db.example.com'",
    "export PGPORT='5433'",
    "export PGSSLMODE='require'",
    "database='rr20_demo'",
  ].join('\n') + '\n');
});

it('accepts a socket URL with no credentials and exports only what the URL names', async () => {
  expect(await parse('postgres:///rr_test')).toBe("database='rr_test'\n");
});

it('unwraps the brackets of an IPv6 literal host, which libpq resolves bare', async () => {
  // A WHATWG URL keeps the brackets in hostname, and PGHOST='[::1]' fails to
  // connect ("could not translate host name"); libpq resolves the bare
  // address, so the parser must export it unwrapped.
  expect(await parse('postgres://u:pw@[::1]:5432/rr_test')).toBe([
    "export PGUSER='u'",
    "export PGPASSWORD='pw'",
    "export PGHOST='::1'",
    "export PGPORT='5432'",
    "database='rr_test'",
  ].join('\n') + '\n');
});

it('quotes hostile component values shell-safely, and the output evals back intact', async () => {
  // A password with a single quote and a space, percent-encoded in the URL the
  // way real generated URLs carry special characters.
  const out = await parse('postgres://u:o%27brien%20x@localhost:5432/rr_test');
  expect(out).toBe([
    "export PGUSER='u'",
    "export PGPASSWORD='o'\\''brien x'",
    "export PGHOST='localhost'",
    "export PGPORT='5432'",
    "database='rr_test'",
  ].join('\n') + '\n');
  // The proof that the quoting is shell-safe: eval the assignments in a real
  // bash and read the exported values back.
  const roundTrip = await run('bash', ['-c', 'eval "$1"; printf \'%s|%s\' "$PGPASSWORD" "$database"', 'roundtrip', out]);
  expect(roundTrip.stdout).toBe("o'brien x|rr_test");
});

it('maps the supported query parameters, and leaves "+" literal as libpq does', async () => {
  expect(await parse('postgresql://h/d?sslcert=/a/b&application_name=rr+backup&connect_timeout=9&options=-c%20search_path=x')).toBe([
    "export PGHOST='h'",
    "export PGSSLCERT='/a/b'",
    "export PGAPPNAME='rr+backup'",
    "export PGCONNECT_TIMEOUT='9'",
    "export PGOPTIONS='-c search_path=x'",
    "database='d'",
  ].join('\n') + '\n');
});

it('refuses malformed or unsupported URLs loudly, without echoing them', async () => {
  const cases: Array<[url: string, message: RegExp]> = [
    ['mysql://user:pw@host/db', /must be a postgres/],
    ['not a url at all', /not a valid connection URL/],
    ['postgres://u:pw@h:5432/', /must name the database/],
    ['postgres://u:pw@h:5432/bad%20name', /cannot be passed safely/],
    ['postgres://u:pw@h:5432/-leading-dash', /cannot be passed safely/],
    ['postgres://u:pw%ZZ@h:5432/d', /invalid percent-escape/],
    ['postgres://u:pw@h:5432/d?channel_binding=require', /query parameter "channel_binding" is not supported/],
    // Identity as query parameters is rejected: the parser would rather fail
    // than guess precedence between components and parameters.
    ['postgres://u:pw@h:5432/d?user=x&password=y', /query parameter "user" is not supported/],
  ];
  for (const [url, message] of cases) {
    const failure = await parseFail(url);
    expect(failure.code, url).toBe(1);
    expect(String(failure.stderr), url).toMatch(message);
    // The refusal never echoes the URL itself or its password.
    expect(String(failure.stderr), url).not.toContain(url);
    expect(String(failure.stderr), url).not.toContain('pw');
  }
});
