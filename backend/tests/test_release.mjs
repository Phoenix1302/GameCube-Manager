// Integration check for a disposable installation with an empty database and
// the bundled qBittorrent, behind nginx. Run inside its web container.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';

const base = 'http://127.0.0.1/api';
async function api(path, token, body, method) {
  return fetch(`${base}/${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
}
async function json(path, token, body, method) {
  const response = await api(path, token, body, method);
  assert.ok(response.ok, `${path}: ${response.status}`);
  return response.json();
}

assert.equal((await json('auth/setup-status')).initialized, false, 'Use an empty test installation');
const { token: admin } = await json('auth/setup', null, { username: 'review-admin', password: 'test-account-only' });
const { user } = await json('users', admin, { username: 'review-player', password: 'test-account-only' });
const { token: player } = await json('auth/login', null, { username: user.username, password: 'test-account-only' });
for (const channel of ['terminal', 'system']) {
  assert.equal((await api(`${channel}/ticket`, null, {})).status, 401);
  assert.equal((await api(`${channel}/ticket`, player, {})).status, 403);
}
await json('settings', admin, { rutracker_cookie: 'example-global' });
const inherited = await json('settings', player);
assert.equal(inherited.cookieSource, 'global');
assert.ok(!JSON.stringify(inherited).includes('example-global'));
await json('settings', player, { rutracker_url: 'https://unused.invalid' });
assert.equal((await json('rutracker/status', player)).baseUrl, inherited.settings.rutracker_url);
assert.equal((await json('settings', player)).settings.rutracker_url, inherited.settings.rutracker_url);
const empty = await json('settings', player, { rutracker_cookie: 'bb_session=; cf_clearance=' });
assert.deepEqual(empty.cookieMeta, { hasSession: false, hasCfClearance: false });
const bbData = await json('settings', player, { rutracker_cookie: 'bb_data=test; cf_clearance=test' });
assert.deepEqual(bbData.cookieMeta, { hasSession: true, hasCfClearance: true });
assert.equal((await json('settings', player, { rutracker_cookie: 'example-personal' })).cookieSource, 'personal');
assert.equal((await json('settings', player, { rutracker_download_mode: 'magnet' })).cookieSource, 'personal');
assert.equal((await json('settings', player, { rutracker_cookie: '' })).cookieSource, 'global');
assert.equal((await json('torrents/list', player)).connected, true);
const form = new FormData();
form.append('file', new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]), 'large.torrent');
const upload = await fetch(`${base}/torrents/upload`, { method: 'POST', headers: { Authorization: `Bearer ${player}` }, body: form });
assert.equal(upload.status, 413);

await json(`users/${user.id}/role`, admin, { role: 'admin' }, 'PUT');
assert.equal((await api('auth/me', player)).status, 401);
const { token: elevated } = await json('auth/login', null, { username: user.username, password: 'test-account-only' });
const { ticket } = await json('terminal/ticket', elevated, {});
const socket = new WebSocket('ws://127.0.0.1/api/terminal/ws', ['gamecube.v1', ticket]);
await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
await json(`users/${user.id}/role`, admin, { role: 'user' }, 'PUT');
await closed;
assert.equal((await api('auth/me', elevated)).status, 401);
console.log('PASS: roles, terminal revocation, RuTracker fallback, qBittorrent and metadata limit');
