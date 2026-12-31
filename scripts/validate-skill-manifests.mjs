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
// Uppercase markers only. An unanchored, case-insensitive "placeholder" flags
// legitimate prose such as "replace the placeholder token".
const PLACEHOLDER = /\b(TODO|TBD|FIXME)\b|\bcoming soon\b/;
const NAME_RE = /^[a-z][a-z0-9-]{1,63}$/;

/**
 * Parse YAML frontmatter (flat keys + block scalars) without a YAML dependency.
 * Only unindented `key:` lines are metadata; indented lines belong to a block
 * scalar or a nested object and must not override the real frontmatter name.
 */
function parseFrontmatter(lines) {
  const fm = {};
  let blockKey = null;
  const blockLines = [];
  const flush = () => {
    if (blockKey) fm[blockKey] = blockLines.join(' ').trim();
    blockKey = null;
    blockLines.length = 0;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (/^---\s*$/.test(line)) { flush(); break; }          // closing fence: whole line
    if (/^\s+$/.test(line) || line === '') { if (blockKey) blockLines.push(''); continue; }
    if (/^[ \t]/.test(line)) {                              // continuation of a block scalar
      if (blockKey) blockLines.push(line.trim());
      continue;
    }
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) { flush(); continue; }
    flush();
    const value = kv[2].trim();
    if (value === '|' || value === '>' || value === '' ) {
      blockKey = kv[1];
      blockLines.length = 0;
    } else {
      fm[kv[1]] = value.replace(/^["']|["']$/g, '');
    }
  }
  flush();
  return fm;
}

function manifest(dir) {
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return { error: 'missing SKILL.md' };
  let body;
  try {
    const st = statSync(file);
    if (!st.isFile()) return { error: 'SKILL.md is not a regular file' };
    body = readFileSync(file, 'utf8');
  } catch (e) {
    return { error: `cannot read SKILL.md: ${e.message}` };
  }
  const lines = body.split('\n');
  if (!/^---\s*$/.test(lines[0] ?? '')) return { error: 'missing YAML frontmatter opening fence' };
  // Closing fence must consume the entire line; `---oops` is malformed.
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---\s*$/.test(lines[i].replace(/\s+$/, ''))) { close = i; break; }
  }
  if (close < 0) return { error: 'missing YAML frontmatter closing fence' };
  const fm = parseFrontmatter(lines.slice(1, close));
  return { fm, body: lines.slice(close + 1).join('\n').trim() };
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
  if (mf.error) { errors.push(`${folder}: ${mf.error}`); continue; }
  const { name, description } = mf.fm;
  if (!NAME_RE.test(name ?? '')) errors.push(`${folder}: invalid or missing frontmatter name`);
  else if (name !== folder) errors.push(`${folder}: name "${name}" != folder`);
  if (!description || PLACEHOLDER.test(description)) errors.push(`${folder}: missing/placeholder description`);
  if (mf.body.length < 40 || PLACEHOLDER.test(mf.body)) errors.push(`${folder}: empty/placeholder body`);
  found.push({ folder, name: name ?? '', description: (description ?? '').slice(0, 90) });
}
if (found.length === 0) errors.push('no skills found under skills/ (nothing was validated)');

const report = { skills: found.length, errors };
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`CLI skills: ${found.length} manifests`);
  if (errors.length) { for (const e of errors) console.error(`  - ${e}`); console.error(`\n${errors.length} problem(s).`); }
  else console.log('OK: every skill folder has a complete, non-placeholder manifest.');
}
process.exitCode = errors.length ? 1 : found.length === 0 ? 2 : 0;
