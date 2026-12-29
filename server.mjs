#!/usr/bin/env node
// claude-usage-mcp — lets an AI read its own Claude plan usage (session + weekly %)
// and hold itself to a budget. Zero dependencies. MCP over stdio, `node server.mjs` for a CLI print,
// or `node server.mjs --statusline` for the Claude Code status bar.
import { readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const BUDGETS = process.env.CLAUDE_USAGE_BUDGETS || join(CLAUDE_DIR, 'usage-budgets.json');
const CACHE = join(CLAUDE_DIR, 'usage-cache.json');
const CACHE_MS = 60_000; // 1-min file cache, shared by the MCP server and every status-bar redraw

function token() {
  if (process.env.CLAUDE_OAUTH_TOKEN) return process.env.CLAUDE_OAUTH_TOKEN;
  let raw;
  const file = join(CLAUDE_DIR, '.credentials.json');
  if (existsSync(file)) raw = readFileSync(file, 'utf8');
  else if (process.platform === 'darwin') {
    raw = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8' });
  }
  const t = raw && JSON.parse(raw).claudeAiOauth?.accessToken;
  if (!t) throw new Error('No Claude login found. Run `claude` and log in with your Pro/Max account.');
  return t;
}

export async function fetchUsage() {
  let c = null;
  try { c = JSON.parse(readFileSync(CACHE, 'utf8')); } catch {}
  if (c && Date.now() - c.at < CACHE_MS) return c.data;
  const auth = `Bearer ${token()}`; // outside the try: "not logged in" must reach the user as is
  let res;
  try {
    res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: auth, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-usage-mcp' },
    });
  } catch (e) { res = { ok: false, status: 0 }; }
  if (res.status === 401) throw new Error('Login token expired. Run any `claude` command once to refresh it, then retry.');
  if (!res.ok) {
    // 429 (many sessions polling) or an outage: the last good numbers, marked with their age, beat an error
    if (c?.data) return { ...c.data, stale_min: Math.round((Date.now() - c.at) / 60000) };
    throw new Error(`Usage endpoint returned ${res.status || 'no answer'} and there are no saved numbers yet`);
  }
  const data = await res.json();
  writeFileSync(CACHE, JSON.stringify({ at: Date.now(), data }));
  return data;
}

const until = (iso) => {
  if (!iso) return null;
  const m = Math.max(0, Math.round((new Date(iso) - Date.now()) / 60000));
  return m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

function summarize(u) {
  const out = {
    session_pct: u.five_hour?.utilization ?? null,
    session_resets_in: until(u.five_hour?.resets_at),
    weekly_pct: u.seven_day?.utilization ?? null,
    weekly_resets_in: until(u.seven_day?.resets_at),
    weekly_resets_at: u.seven_day?.resets_at ?? null,
    ...(u.stale_min != null && { stale_min: u.stale_min }),
  };
  // Per-model weekly caps (e.g. Opus/Fable) come through `limits` with a scope.
  for (const l of u.limits || []) {
    const name = l.scope?.model?.display_name;
    if (l.group === 'weekly' && name) out[`weekly_${name.toLowerCase()}_pct`] = l.percent;
  }
  return out;
}

// --- budgets: "spend at most N% of the weekly limit on project X" ---
const load = () => (existsSync(BUDGETS) && JSON.parse(readFileSync(BUDGETS, 'utf8') || '{}')) || {}; // an empty file reads as no budgets
const save = (b) => writeFileSync(BUDGETS, JSON.stringify(b, null, 2));

// The endpoint's reset time jitters by fractions of a second between calls; only a move of over an hour is a new week.
const rolled = (was, now) => {
  const d = Date.parse(now) - Date.parse(was);
  return Number.isNaN(d) ? was !== now : Math.abs(d) > 3_600_000;
};
// The % a budget tracks: the whole weekly, or one model's weekly cap (model: 'fable' -> weekly_fable_pct).
const pctOf = (b, s) => (b.model ? s[`weekly_${b.model}_pct`] ?? 0 : s.weekly_pct);

export function measure(b, s) {
  const pct = pctOf(b, s);
  // Weekly window rolled over since we last looked: bank what was spent, restart from 0.
  if (b.resets_at && s.weekly_resets_at && rolled(b.resets_at, s.weekly_resets_at)) {
    b.carried += b.last_pct - b.baseline_pct;
    b.baseline_pct = 0;
  }
  b.last_pct = pct;
  b.resets_at = s.weekly_resets_at;
  const used = +(b.carried + pct - b.baseline_pct).toFixed(1);
  const left = +(b.limit_pct - used).toFixed(1);
  return {
    project: b.name, ...(b.model && { model: b.model }), budget_pct: b.limit_pct, used_pct: used, remaining_pct: left,
    status: left <= 0 ? 'OVER_BUDGET — stop work on this project and tell the user' : left < b.limit_pct * 0.2 ? 'LOW — wrap up' : 'OK',
    weekly_pct_now: pct, started: b.started,
    note: `Measured as the change in the account-wide ${b.model ? `${b.model} ` : ''}weekly %, so work in other sessions during this time also counts.`,
  };
}

const TOOLS = [
  { name: 'get_usage', description: 'Get your real Claude plan usage right now: session (5-hour) % and weekly % used, per-model weekly caps, and time until each resets. Call this before starting large work and whenever the user asks about usage or limits.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'budget_start', description: 'Start a usage budget for a project, e.g. "spend at most 20% of my weekly on X". Records the current weekly % as the starting point. Restarting an existing name resets it.',
    inputSchema: { type: 'object', required: ['project', 'weekly_pct'], properties: {
      project: { type: 'string', description: 'Project name' },
      weekly_pct: { type: 'number', description: 'Max share of the weekly limit, in percentage points (20 = 20%)' },
      model: { type: 'string', description: "Track one model's own weekly cap instead of the whole weekly, e.g. 'fable' (reads weekly_fable_pct)" } } } },
  { name: 'budget_check', description: 'Check how much of a project budget is used and left. Call this between major steps of budgeted work; stop when status is OVER_BUDGET. Omit project to list all budgets.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' } } } },
  { name: 'budget_end', description: 'Delete a project budget.',
    inputSchema: { type: 'object', required: ['project'], properties: { project: { type: 'string' } } } },
];

async function call(name, a = {}) {
  if (name === 'budget_end') { const b = load(); delete b[a.project]; save(b); return { deleted: a.project }; }
  const s = summarize(await fetchUsage());
  if (name === 'get_usage') return s;
  const all = load();
  if (name === 'budget_start') {
    if (!(a.weekly_pct > 0 && a.weekly_pct <= 100)) throw new Error('weekly_pct must be between 0 and 100');
    const m = a.model ? String(a.model).toLowerCase() : undefined;
    const base = pctOf({ model: m }, s);
    all[a.project] = { name: a.project, ...(m && { model: m }), limit_pct: a.weekly_pct, baseline_pct: base, carried: 0,
      last_pct: base, resets_at: s.weekly_resets_at, started: new Date().toISOString() };
    const r = measure(all[a.project], s); save(all); return r;
  }
  if (name === 'budget_check') {
    const names = a.project ? [a.project] : Object.keys(all);
    if (a.project && !all[a.project]) throw new Error(`No budget named "${a.project}". Start one with budget_start.`);
    const r = names.map((n) => measure(all[n], s)); save(all);
    return a.project ? r[0] : r;
  }
  throw new Error(`Unknown tool ${name}`);
}

// realpath: npx / global installs launch us through a symlink; also survives spaces in paths.
const isMain = !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

// --- Status bar: one line, colored when a limit gets close ---
const tint = (pct, text) => (pct >= 90 ? `\x1b[31m${text}\x1b[0m` : pct >= 75 ? `\x1b[33m${text}\x1b[0m` : text);
if (isMain && process.argv.includes('--statusline')) {
  try {
    const u = await call('get_usage');
    const parts = [
      tint(u.session_pct, `session ${Math.round(u.session_pct)}% (${u.session_resets_in})`),
      tint(u.weekly_pct, `week ${Math.round(u.weekly_pct)}% (${u.weekly_resets_in})`),
      ...(u.weekly_fable_pct != null ? [tint(u.weekly_fable_pct, `fable ${u.weekly_fable_pct}%`)] : []),
      ...(await call('budget_check')).map((b) =>
        tint((b.used_pct / b.budget_pct) * 100, `${b.project} ${b.used_pct}/${b.budget_pct}%`)),
    ];
    console.log(parts.join('  ·  '));
  } catch (e) {
    console.log(`usage: ${e.message}`);
  }
  process.exit(0);
}

// --- CLI: `node server.mjs` (in a terminal) prints usage + budgets ---
if (isMain && process.stdin.isTTY) {
  console.log(JSON.stringify({ usage: await call('get_usage'), budgets: await call('budget_check') }, null, 2));
  process.exit(0);
}

// --- MCP stdio (newline-delimited JSON-RPC) ---
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
if (isMain) createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications need no reply
  if (method === 'initialize') return send({ id, result: {
    protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} },
    serverInfo: { name: 'claude-usage', version: '0.1.0' } } });
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    try {
      const r = await call(params.name, params.arguments);
      return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] } });
    } catch (e) {
      return send({ id, result: { isError: true, content: [{ type: 'text', text: e.message }] } });
    }
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
});
