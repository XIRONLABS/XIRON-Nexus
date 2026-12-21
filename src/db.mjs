// Thin database wrapper: node-postgres in production (Supabase), PGlite in tests.
import pg from 'pg';
import { readFileSync } from 'node:fs';

// TLS is always verified for remote databases. Supabase signs its database certificates with
// its own root CA: download it from Project Settings > Database > SSL Configuration and put
// the PEM text in DATABASE_CA_CERT (or a file path in DATABASE_CA_CERT_FILE).
export function tlsOptions(url, env = process.env) {
  if (/@(localhost|127\.0\.0\.1)(:|\/)/.test(url)) return false;
  let ca = (env.DATABASE_CA_CERT || env.DATABASE_CA_PEM) ? (env.DATABASE_CA_CERT || env.DATABASE_CA_PEM).replace(/\\n/g, '\n') : null;
  if (!ca && env.DATABASE_CA_CERT_FILE) ca = readFileSync(env.DATABASE_CA_CERT_FILE, 'utf8');
  if (ca && !/-----BEGIN CERTIFICATE-----/.test(ca)) throw new Error('DATABASE_CA_CERT is not a PEM certificate.');
  const host = (() => { try { return new URL(url).hostname; } catch { return undefined; } })();
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}), servername: host };
}

export function createPgDb(url, env = process.env) {
  if (!url) throw new Error('DATABASE_URL is required (Supabase > Project Settings > Database > Connection string).');
  // Strip sslmode from the URL so it cannot override the verified TLS settings below.
  const clean = url.replace(/([?&])(sslmode|sslrootcert|sslcert|sslkey|ssl|uselibpqcompat)=[^&]*&?/g, '$1').replace(/[?&]$/, '');
  const ssl = tlsOptions(clean, env);
  const pool = new pg.Pool({ connectionString: clean, ssl, max: 8, idleTimeoutMillis: 30000 });
  return {
    query: (sql, params) => pool.query(sql, params),
    async tx(fn) { const c = await pool.connect(); try { await c.query('begin'); const r = await fn({ query: (s, p) => c.query(s, p) }); await c.query('commit'); return r; } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); } },
    close: () => pool.end(),
  };
}

export function wrapPglite(pgl) {
  return {
    query: (sql, params) => pgl.query(sql, params),
    tx: (fn) => pgl.transaction((t) => fn({ query: (s, p) => t.query(s, p) })),
    close: () => pgl.close(),
  };
}
