// Applies supabase/schema.sql to the database in DATABASE_URL. Safe to run again.
import { readFileSync } from 'node:fs';
import pg from 'pg';
const url = process.env.DATABASE_URL; if (!url) { console.error('Set DATABASE_URL'); process.exit(1); }
const c = new pg.Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
await c.connect(); await c.query(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8')); await c.end();
console.log('Schema applied.');
