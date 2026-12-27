#!/usr/bin/env bash
# Decompose DATABASE_URL into the libpq connection environment variables that
# psql, pg_dump and pg_restore read, plus a bare $database name. The RR-11
# backup and restore scripts eval this script's output (see backup.sh and
# restore.sh): every process's arguments are visible to any local user (ps),
# so the connection URL — which can carry a password — must never reach a
# command line. libpq refuses to expand a URI from PGDATABASE (verified against
# libpq 17: a URI in PGDATABASE falls back to the socket and the OS user), so
# the URL is decomposed into the single-key variables libpq does read:
# credentials and host travel through the environment, and the database name
# alone — not a secret, and already printed by the scripts' own log lines — is
# returned as $database for the scripts to pass explicitly, because pg_restore
# requires --dbname and does not read PGDATABASE.
#
# Output: single-quoted shell assignment lines, and nothing else. On any
# malformed or unsupported URL the reason is printed to stderr WITHOUT echoing
# the URL, and the script exits 1 — a URL this parser does not fully understand
# must fail loudly, never connect with silently dropped settings.
#
# Supported shape: postgres://[user[:password]@][host][:port]/database with
# optional ?sslmode= & sslcert= & sslkey= & sslrootcert= & sslpassword= &
# connect_timeout= & application_name= & options= parameters. The host may be
# an IPv6 literal in brackets; WHATWG URLs keep the brackets in hostname, but
# libpq resolves the bare address (PGHOST="[::1]" fails to translate), so the
# brackets are stripped. Identity (user, password, host, port, dbname) as
# query parameters is rejected — write it as URL components — and so is every
# other query parameter. Requires node.
#
# Usage (from a script): pg_env=$(scripts/pg-url-env.sh <label>); eval "$pg_env"
set -euo pipefail

node -e '
  const label = process.argv[1] || "pg-url-env";
  const fail = message => { console.error(label + ": " + message); process.exit(1); };
  // Shell-quote a value for bash eval: everything inside single quotes is
  // literal, so only the quote character itself needs the '\'' dance.
  const quote = value => {
    const sq = String.fromCharCode(39);
    return sq + String(value).split(sq).join(sq + String.fromCharCode(92) + sq + sq) + sq;
  };
  const unquote = value => {
    try { return decodeURIComponent(value); } catch { fail("DATABASE_URL contains an invalid percent-escape"); }
  };
  let url;
  try { url = new URL(process.env.DATABASE_URL); } catch { fail("DATABASE_URL is not a valid connection URL"); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    fail("DATABASE_URL must be a postgres:// or postgresql:// connection URL");
  }
  const out = [];
  const env = (name, value) => out.push("export " + name + "=" + quote(value));
  if (url.username !== "") env("PGUSER", unquote(url.username));
  if (url.password !== "") env("PGPASSWORD", unquote(url.password));
  if (url.hostname !== "") {
    // An IPv6 literal keeps its brackets in url.hostname; libpq resolves the
    // bare address only, so unwrap the brackets before exporting PGHOST.
    const host = unquote(url.hostname);
    env("PGHOST", host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);
  }
  if (url.port !== "") env("PGPORT", url.port);
  // Parse the query manually (not URLSearchParams, which decodes "+" as a
  // space): libpq percent-decodes query components and leaves "+" literal.
  const known = {
    sslmode: "PGSSLMODE", sslcert: "PGSSLCERT", sslkey: "PGSSLKEY",
    sslrootcert: "PGSSLROOTCERT", sslpassword: "PGSSLPASSWORD",
    connect_timeout: "PGCONNECT_TIMEOUT", application_name: "PGAPPNAME", options: "PGOPTIONS",
  };
  const query = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const key = unquote(eq === -1 ? pair : pair.slice(0, eq));
    const name = known[key];
    if (!name) {
      fail("DATABASE_URL query parameter \"" + key + "\" is not supported (supported: " + Object.keys(known).join(", ")
        + "); write user, password, host, port and the database name as URL components");
    }
    env(name, unquote(eq === -1 ? "" : pair.slice(eq + 1)));
  }
  const database = unquote(url.pathname.replace(/^\/+/, ""));
  if (database === "") fail("DATABASE_URL must name the database (postgres://user:pass@host/database)");
  // A leading dash would be read as an option by psql/pg_dump; anything else
  // outside this set could make libpq parse the value as a conninfo string.
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(database)) {
    fail("DATABASE_URL names a database whose name cannot be passed safely (allowed: letters, digits, _ and -, not starting with -)");
  }
  out.push("database=" + quote(database));
  process.stdout.write(out.join("\n") + "\n");
' "${1:-pg-url-env}"
