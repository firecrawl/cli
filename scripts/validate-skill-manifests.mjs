#!/usr/bin/env node
/**
 * Verify that every skill shipped by the CLI has a usable manifest.
 *
 * Root cause: skills/ is published alongside the CLI and consumed by agents as
 * the primary discovery surface. A directory without SKILL.md, or with a name
 * that differs from the folder, is invisible (or ambiguous) to the agent, but
 * `scripts/build-binaries.sh` will still package it. Nothing checks this.
 *
 *   node scripts/validate-skill-manifests.mjs
 *   node scripts/validate-skill-manifests.mjs --json
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SKILLS = join(REPO, 'skills');
const PLACEHOLDER = /\b(TODO|TBD|FIXME|placeholder|coming soon)\b/i;
const NAME_RE = /^[a-z][a-z0-9-]{1,63}$/;

function manifest(dir) {
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return null;
  const body = readFileSync(file, 'utf8');
  const m = /^---\s*\n([\s\S]*?)\n---/.exec(body);
  const fm = {};
  if (m) for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { fm, body: m ? body.slice(m[0].length).trim() : body.trim() };
}

const errors = [];
const found = [];
let dirs;
try {
  dirs = readdirSync(SKILLS).filter((e) => !e.startsWith('.')).map((e) => join(SKILLS, e))
    .filter((p) => { try { return statSync(p).isDirectory(); } catch { return false; } });
} catch { dirs = []; }

for (const dir of dirs) {
  const folder = relative(SKILLS, dir);
  const mf = manifest(dir);
  if (!mf) { errors.push(`${folder}: missing SKILL.md`); continue; }
  const { name, description } = mf.fm;
  if (!NAME_RE.test(name ?? '')) errors.push(`${folder}: invalid or missing frontmatter name`);
  else if (name !== folder) errors.push(`${folder}: name "${name}" != folder`);
  if (!description || PLACEHOLDER.test(description)) errors.push(`${folder}: missing/placeholder description`);
  if (mf.body.length < 40 || PLACEHOLDER.test(mf.body)) errors.push(`${folder}: empty/placeholder body`);
  found.push({ folder, name: name ?? '', description: (description ?? '').slice(0, 90) });
}

const report = { skills: found.length, errors };
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`CLI skills: ${found.length} manifests`);
  if (errors.length) { for (const e of errors) console.error(`  - ${e}`); console.error(`\n${errors.length} problem(s).`); }
  else console.log('OK: every skill folder has a complete, non-placeholder manifest.');
}
process.exitCode = errors.length ? 1 : found.length === 0 ? 2 : 0;
