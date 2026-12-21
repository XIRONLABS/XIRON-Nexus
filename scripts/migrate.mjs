// Applies supabase/schema.sql to the database in DATABASE_URL. Safe to run again.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { tlsOptions } from '../src/db.mjs';
const url = process.env.DATABASE_URL; if (!url) { console.error('Set DATABASE_URL'); process.exit(1); }
const clean = url.replace(/([?&])(sslmode|sslrootcert|sslcert|sslkey)=[^&]*&?/g, '$1').replace(/[?&]$/, '');
const c = new pg.Client({ connectionString: clean, ssl: tlsOptions(clean) });
await c.connect(); await c.query(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8')); await c.end();
console.log('Schema applied.');
