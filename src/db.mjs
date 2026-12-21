// Thin database wrapper: node-postgres in production (Supabase), PGlite in tests.
import pg from 'pg';

export function createPgDb(url) {
  if (!url) throw new Error('DATABASE_URL is required (Supabase > Project Settings > Database > Connection string).');
  const parsed = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  const ssl = local ? false : { rejectUnauthorized: true, ...(process.env.DATABASE_CA_PEM ? { ca: process.env.DATABASE_CA_PEM.replace(/\\n/g, '\n') } : {}) };
  // Prevent connection-string SSL options from overriding the verified TLS settings.
  for (const key of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'ssl', 'uselibpqcompat']) parsed.searchParams.delete(key);
  const pool = new pg.Pool({ connectionString: parsed.toString(), ssl, max: 8, idleTimeoutMillis: 30000 });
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
