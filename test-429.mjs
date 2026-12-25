// The usage endpoint answers 429 when many sessions poll it: get_usage must return the last good numbers (marked stale), not an error.
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const d = mkdtempSync(join(tmpdir(), 'cu-'));
process.env.CLAUDE_CONFIG_DIR = d;
writeFileSync(join(d, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test' } }));
writeFileSync(join(d, 'usage-cache.json'), JSON.stringify({ at: Date.now() - 10 * 60000, data: { five_hour: { utilization: 31 }, seven_day: { utilization: 45 } } }));
globalThis.fetch = async () => ({ ok: false, status: 429 });
const { fetchUsage } = await import('./server.mjs');
const u = await fetchUsage();
assert.equal(u.seven_day.utilization, 45); assert.equal(u.stale_min, 10);
writeFileSync(join(d, 'usage-cache.json'), '');   // no saved numbers: a clear error, not a crash
await assert.rejects(fetchUsage(), /429 and there are no saved numbers/);
console.log('ok 429 -> last good numbers, marked stale');
if (process.platform !== "darwin") {   // not logged in: say so (macOS would look in the keychain)
  writeFileSync(join(d, ".credentials.json"), "{}"); delete process.env.CLAUDE_OAUTH_TOKEN;
  await assert.rejects(fetchUsage(), /No Claude login found/);
}
