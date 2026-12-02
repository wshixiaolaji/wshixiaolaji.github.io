const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright');

let browser, server, origin;
const root = join(__dirname, '..');

before(async () => {
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server/lan_server.mjs'], {
    cwd: root, env: { ...process.env, RTC_LAN_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('error', reject);
    server.once('exit', code => reject(new Error(`Server exited: ${code}`)));
  });
  browser = await chromium.launch({
    ...(process.env.RTC_BROWSER_CHANNEL ? { channel: process.env.RTC_BROWSER_CHANNEL } : {}),
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--enable-unsafe-swiftshader'],
  });
});

after(async () => {
  await browser?.close();
  server?.kill();
});

async function makeContext() {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  await context.route(/fonts\.googleapis\.com|cdn\.jsdelivr\.net|storage\.googleapis\.com/, route => route.abort());
  // Use the repository's real signaling server, without a public Worker or TURN dependency.
  await context.route('**/config.js', route => route.fulfill({ contentType: 'application/javascript', body: 'window.RTC_CONFIG = {};' }));
  return context;
}

async function startSender(context) {
  const page = await context.newPage();
  await page.goto(origin);
  await page.locator('#startBtn').click();
  await page.waitForFunction(() => !!document.querySelector('#copyLinkBtn').dataset.shareUrl);
  return { page, link: await page.locator('#copyLinkBtn').getAttribute('data-share-url') };
}

async function expectFrames(page, timeout = 8000) {
  await page.waitForFunction(() => {
    const video = document.querySelector('#remoteVideo');
    return video.videoWidth > 0 && video.readyState >= 2 && video.currentTime > 0;
  }, null, { timeout });
  const before = await page.locator('#remoteVideo').evaluate(video => video.currentTime);
  await page.waitForFunction(time => document.querySelector('#remoteVideo').currentTime > time + 0.1, before, { timeout });
}

test('share link receives moving video and survives a second viewer leaving', async () => {
  const context = await makeContext();
  try {
    const sender = await startSender(context);
    const receiver = await context.newPage();
    await receiver.goto(sender.link);
    await expectFrames(receiver);
    const second = await context.newPage();
    await second.goto(sender.link);
    await expectFrames(second);
    await second.locator('#stopBtn').click();
    await expectFrames(receiver);
    await sender.page.locator('#stopBtn').click();
  } finally { await context.close(); }
});

test('receiver recovers when its first signaling poll has a transient network failure', async () => {
  const context = await makeContext();
  try {
    const sender = await startSender(context);
    const receiver = await context.newPage();
    let failures = 0;
    await receiver.route('**/api/sessions/*/messages*', route => {
      if (route.request().method() === 'GET' && failures++ === 0) return route.abort('failed');
      return route.continue();
    });
    await receiver.goto(sender.link);
    await expectFrames(receiver);
    await sender.page.locator('#stopBtn').click();
  } finally { await context.close(); }
});

test('root redirect preserves the receiver session and hash', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
  let destination;
  const location = {
    href: 'https://example.github.io/?role=viewer&session=0123456789abcdef0123456789abcdef#watch',
    search: '?role=viewer&session=0123456789abcdef0123456789abcdef', hash: '#watch',
    replace(value) { destination = new URL(value, this.href); },
  };
  const anchor = {};
  vm.runInNewContext(script, { window: { location }, location, URL, document: { querySelector: () => anchor, getElementById: () => anchor } });
  assert.equal(destination.pathname, '/dist/');
  assert.equal(destination.searchParams.get('session'), '0123456789abcdef0123456789abcdef');
  assert.equal(destination.searchParams.get('role'), 'viewer');
  assert.equal(destination.hash, '#watch');
  assert.doesNotMatch(html, /http-equiv=["']refresh["']/i);
});

test('signaling retries do not deliver a description twice', async () => {
  const request = async (path, token, body) => {
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.ok(res.ok);
    return res.json();
  };
  const session = await request('/api/sessions', null, {});
  const viewer = await request(`/api/sessions/${session.id}/join`, null, {});
  const path = `/api/sessions/${session.id}/messages`;
  const message = { id: 'retry-test-offer', type: 'offer', peerId: viewer.peerId, data: { type: 'offer', sdp: 'test' } };
  await request(path, session.token, message);
  await request(path, session.token, message);
  const received = await request(path, viewer.token);
  assert.equal(received.messages.length, 1);
  await request(`/api/sessions/${session.id}/leave`, session.token, {});
});

test('video stays visible if a GPU renderer fails after initialization', async () => {
  const context = await makeContext();
  try {
    const sender = await startSender(context);
    const receiver = await context.newPage();
    await receiver.addInitScript(() => {
      // The GPU initializes successfully, but a texture upload fails on the first video frame.
      const upload = WebGLRenderingContext.prototype.texImage2D;
      WebGLRenderingContext.prototype.texImage2D = function (...args) {
        if (args.some(arg => arg instanceof HTMLVideoElement)) throw new Error('Simulated GPU loss');
        return upload.apply(this, args);
      };
    });
    await receiver.goto(sender.link);
    await expectFrames(receiver);
    await receiver.waitForFunction(() => {
      const fallback = document.querySelector('#fallbackGL');
      return getComputedStyle(fallback).display !== 'none' && fallback.videoWidth > 0 && !fallback.paused;
    }, null, { timeout: 5000 });
    await sender.page.locator('#stopBtn').click();
  } finally { await context.close(); }
});

test('receiver recovers when an offer response is lost after the server sent it', async () => {
  const context = await makeContext();
  try {
    const sender = await startSender(context);
    const receiver = await context.newPage();
    let dropped = false;
    await receiver.route('**/api/sessions/*/messages*', async route => {
      if (route.request().method() !== 'GET' || dropped) return route.continue();
      const response = await route.fetch();
      const result = await response.json();
      if (result.messages?.some(message => message.type === 'offer')) {
        dropped = true;
        return route.abort('failed');
      }
      return route.fulfill({ response });
    });
    await receiver.goto(sender.link);
    await expectFrames(receiver);
    assert.ok(dropped);
    await sender.page.locator('#stopBtn').click();
  } finally { await context.close(); }
});

test('lost POST responses are retried without interrupting playback', async () => {
  const context = await makeContext();
  try {
    const sender = await startSender(context);
    let dropped = false;
    const offerIds = [];
    await sender.page.route('**/api/sessions/*/messages*', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const data = route.request().postDataJSON();
      if (data.type !== 'offer') return route.continue();
      offerIds.push(data.id);
      if (dropped) return route.continue();
      await route.fetch();
      dropped = true;
      return route.abort('failed');
    });
    const receiver = await context.newPage();
    await receiver.goto(sender.link);
    await expectFrames(receiver);
    await sender.page.waitForFunction(() => document.querySelector('#streamState').textContent.includes('SENDING · 1'));
    await expectFrames(receiver);
    assert.ok(dropped);
    assert.ok(offerIds.length >= 2);
    assert.equal(new Set(offerIds).size, 1);
    await sender.page.locator('#stopBtn').click();
  } finally { await context.close(); }
});

test('streamless audio arriving after video does not replace the picture', async () => {
  const context = await makeContext();
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async options => {
        const stream = await getUserMedia(options);
        const tracks = stream.getTracks.bind(stream);
        stream.getTracks = () => tracks().sort((a, b) => (a.kind === 'video' ? -1 : 1));
        return stream;
      };
      const addTrack = RTCPeerConnection.prototype.addTrack;
      RTCPeerConnection.prototype.addTrack = function (track) { return addTrack.call(this, track); };
    });
    await page.goto(origin);
    await page.locator('#startBtn').click();
    await page.waitForFunction(() => !!document.querySelector('#copyLinkBtn').dataset.shareUrl);
    const receiver = await context.newPage();
    await receiver.goto(await page.locator('#copyLinkBtn').getAttribute('data-share-url'));
    await expectFrames(receiver);
    const kinds = await receiver.locator('#remoteVideo').evaluate(video => video.srcObject.getTracks().map(track => track.kind).sort());
    assert.deepEqual(kinds, ['audio', 'video']);
    await page.locator('#stopBtn').click();
  } finally { await context.close(); }
});

test('a browser playback restriction offers an explicit picture play button', async () => {
  const context = await makeContext();
  try {
    const sender = await startSender(context);
    const receiver = await context.newPage();
    await receiver.addInitScript(() => {
      const source = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        ...source, set(value) { if (this.id === 'remoteVideo') this.autoplay = false; source.set.call(this, value); },
      });
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (this.id === 'remoteVideo' && !window.allowVideoPlayback) return Promise.reject(new DOMException('Needs user interaction', 'NotAllowedError'));
        return play.call(this);
      };
      document.addEventListener('click', event => {
        if (event.target.id === 'audioPlayBtn') window.allowVideoPlayback = true;
      }, true);
    });
    await receiver.goto(sender.link);
    await receiver.locator('#audioPlayBtn[data-action="video"]').waitFor({ state: 'visible' });
    await receiver.locator('#audioPlayBtn').click();
    await expectFrames(receiver);
    await sender.page.locator('#stopBtn').click();
  } finally { await context.close(); }
});
