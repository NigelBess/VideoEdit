// Gathers exactly the files the browser needs into infra/site, which is what gets uploaded.
import { cpSync, mkdirSync, rmSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const out = new URL('site/', import.meta.url);
rmSync(out, { recursive: true, force: true });
mkdirSync(new URL('dist/', out), { recursive: true });
for (const f of ['index.html', 'style.css', 'dist/app.js', 'dist/app.js.map']) cpSync(new URL(f, root), new URL(f, out));
