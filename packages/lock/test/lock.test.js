import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {TOKEN_HEADER, checkRequest, hostsFor, lockServer, newToken} from '../src/index.js';

const hosts = hostsFor(5000, 'studio.ensemble.localhost');

test('host: only the server\'s own names pass', () => {
  assert.equal(checkRequest({host: '127.0.0.1:5000'}, {hosts, token: null}).ok, true);
  assert.equal(checkRequest({host: 'studio.ensemble.localhost'}, {hosts, token: null}).ok, true);
  assert.deepEqual(checkRequest({host: 'evil.example:5000'}, {hosts, token: null}), {ok: false, status: 403, reason: 'foreign host'});
  assert.equal(checkRequest({}, {hosts, token: null}).ok, false);
});

test('origin: absent passes, own passes, foreign and unparsable are refused', () => {
  const lock = {hosts, token: null};
  assert.equal(checkRequest({host: '127.0.0.1:5000', origin: 'http://127.0.0.1:5000'}, lock).ok, true);
  assert.equal(checkRequest({host: '127.0.0.1:5000', origin: 'http://studio.ensemble.localhost'}, lock).ok, true);
  assert.equal(checkRequest({host: '127.0.0.1:5000', origin: 'https://example.com'}, lock).ok, false);
  assert.equal(checkRequest({host: '127.0.0.1:5000', origin: 'null'}, lock).ok, false);
  assert.equal(checkRequest({host: '127.0.0.1:5000', origin: 'file://'}, lock).ok, false);
});

test('token: required when set, by header or query; wrong and missing are 401', () => {
  const token = newToken();
  const lock = {hosts, token};
  assert.equal(checkRequest({host: '127.0.0.1:5000', token}, lock).ok, true);
  assert.equal(checkRequest({host: '127.0.0.1:5000', url: `/a/b?x=1&ensemble_token=${token}`}, lock).ok, true);
  assert.deepEqual(checkRequest({host: '127.0.0.1:5000'}, lock), {ok: false, status: 401, reason: 'missing token'});
  assert.deepEqual(checkRequest({host: '127.0.0.1:5000', token: token + 'x'}, lock), {ok: false, status: 401, reason: 'wrong token'});
  // The host check comes first: a foreign host learns nothing about the token.
  assert.equal(checkRequest({host: 'evil.example', token}, lock).status, 403);
});

test('lockServer: refuses before the server\'s own listeners, for requests and upgrades', async () => {
  const token = newToken();
  let reached = 0;
  const server = http.createServer((_req, res) => {
    reached++;
    res.end('ok');
  });
  let upgrades = 0;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const {port} = /** @type {import('node:net').AddressInfo} */ (server.address());
  const logged = [];
  lockServer(server, {hosts: hostsFor(port), token, log: (level, message, extra) => logged.push({level, message, extra})});
  // Added after the lock, as a framework would: still behind it.
  server.on('upgrade', (_req, socket) => {
    upgrades++;
    socket.destroy();
  });
  const get = (headers) => fetch(`http://127.0.0.1:${port}/x?secret=1`, {headers}).then((r) => r.status);
  assert.equal(await get({}), 401);
  assert.equal(await get({[TOKEN_HEADER]: 'nope'}), 401);
  assert.equal(reached, 0);
  assert.equal(await get({[TOKEN_HEADER]: token}), 200);
  assert.equal(await get({[TOKEN_HEADER]: token, origin: 'https://example.com'}), 403);
  assert.equal(reached, 1);

  const upgrade = (headers) =>
    new Promise((resolve) => {
      const req = http.request({host: '127.0.0.1', port, path: '/ws', headers: {Connection: 'Upgrade', Upgrade: 'websocket', ...headers}});
      req.on('response', (res) => resolve(res.statusCode));
      req.on('upgrade', (res) => resolve(res.statusCode));
      req.on('error', () => resolve('closed'));
      req.end();
    });
  assert.equal(await upgrade({}), 401);
  assert.equal(upgrades, 0);
  assert.equal(await upgrade({[TOKEN_HEADER]: token}), 'closed');
  assert.equal(upgrades, 1);
  // Refusals are logged without the query string.
  assert.ok(logged.some((l) => l.level === 'warn' && l.extra?.path === '/x' && l.extra?.reason === 'missing token'));
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
