const { test } = require('node:test');
const assert = require('node:assert/strict');

test('Durable Object deduplicates a retried offer across restarts', async () => {
  const { SessionCoordinator } = await import('../cloudflare/worker.js');
  const entries = new Map();
  const state = {
    storage: {
      async get(key) { return structuredClone(entries.get(key)); },
      async put(key, value) { entries.set(key, structuredClone(value)); },
      async delete(key) { entries.delete(key); },
    },
    blockConcurrencyWhile(callback) { return callback(); },
  };
  let coordinator = new SessionCoordinator(state, {});
  const path = '/api/sessions/' + 'a'.repeat(32);
  const request = async (suffix, token, body) => {
    const response = await coordinator.fetch(new Request('https://session.internal' + path + suffix, {
      method: body ? 'POST' : 'GET', headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    assert.ok(response.ok);
    return response.json();
  };
  const host = await request('', null, {});
  const viewer = await request('/join', null, {});
  const offer = { id: 'duplicate-offer', type: 'offer', peerId: viewer.peerId, data: { type: 'offer', sdp: 'test' } };
  await request('/messages', host.token, offer);
  coordinator = new SessionCoordinator(state, {});
  await request('/messages', host.token, offer);
  const messages = await request('/messages', viewer.token);
  assert.equal(messages.messages.length, 1);
});

test('unacknowledged Worker messages survive a lost poll response and restart', async () => {
  const { SessionCoordinator } = await import('../cloudflare/worker.js');
  const entries = new Map();
  const state = {
    storage: {
      async get(key) { return structuredClone(entries.get(key)); },
      async put(key, value) { entries.set(key, structuredClone(value)); },
      async delete(key) { entries.delete(key); },
    },
    blockConcurrencyWhile(callback) { return callback(); },
  };
  let coordinator = new SessionCoordinator(state, {});
  const path = '/api/sessions/' + 'b'.repeat(32);
  const request = async (suffix, token, body) => {
    const response = await coordinator.fetch(new Request('https://session.internal' + path + suffix, {
      method: body ? 'POST' : 'GET', headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    assert.ok(response.ok);
    return response.json();
  };
  const host = await request('', null, {});
  const viewer = await request('/join', null, {});
  await request('/messages', host.token, { id: 'offer-1', type: 'offer', peerId: viewer.peerId, data: { sdp: 'offer' } });
  const lost = await request('/messages?after=0', viewer.token);
  coordinator = new SessionCoordinator(state, {});
  const retried = await request('/messages?after=0', viewer.token);
  assert.deepEqual(retried, lost);
  await request('/messages', host.token, { id: 'ice-1', type: 'candidate', peerId: viewer.peerId, data: { candidate: 'test' } });
  const acknowledged = await request('/messages?after=' + retried.messages[0].seq, viewer.token);
  assert.equal(acknowledged.messages.length, 1);
  assert.equal(acknowledged.messages[0].type, 'candidate');
});

test('Worker forwards the acknowledgment cursor to the Durable Object', async () => {
  const { default: worker } = await import('../cloudflare/worker.js');
  const env = {
    SESSIONS: {
      idFromName: name => name,
      get: () => ({ fetch: async request => {
        assert.equal(new URL(request.url).searchParams.get('after'), '12');
        return Response.json({ messages: [] });
      } }),
    },
  };
  const result = await worker.fetch(new Request('https://example.workers.dev/api/sessions/' + 'a'.repeat(32) + '/messages?after=12'), env);
  assert.equal(result.status, 200);
});

test('Worker obtains temporary Cloudflare TURN credentials without exposing its key', async t => {
  const { default: worker } = await import('../cloudflare/worker.js');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://rtc.live.cloudflare.com/v1/turn/keys/test-key/credentials/generate-ice-servers');
    assert.equal(options.headers.Authorization, 'Bearer private-key-secret');
    assert.equal(JSON.parse(options.body).ttl, 3600);
    return Response.json({ iceServers: [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'temporary-user', credential: 'temporary-password' }] }, { status: 201 });
  });
  const response = await worker.fetch(new Request('https://example.workers.dev/api/ice-config'), { TURN_KEY_ID: 'test-key', TURN_KEY_API_TOKEN: 'private-key-secret' });
  assert.equal(response.status, 200);
  const payload = await response.text();
  assert.ok(payload.includes('turns:turn.cloudflare.com'));
  assert.ok(!payload.includes('private-key-secret'));
});
