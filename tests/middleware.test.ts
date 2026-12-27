import path from 'path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import express from 'express';
import {
  makeRequireKey,
  makeRequireMatchingAgent,
  makeLimiter,
  requireXhr,
  serveHtml,
} from '../src/middleware.js';
import { runWithLocale } from '../src/i18n.js';
import type { KeyInfo } from '../src/types.js';

function makeKeyInfo(agent: string): KeyInfo {
  return {
    created: new Date(),
    ip: '127.0.0.1',
    network: '127.0.0.1',
    agent,
    files: [],
    urls: [],
    timer: null,
    pendingUploads: 0,
    pendingFilenames: [],
    alive: new Date(),
  };
}

function makeApp(middleware: express.RequestHandler) {
  const app = express();
  app.get('/:key', middleware, (_req, res) => {
    res.json({ key: res.locals.key, hasInfo: !!res.locals.keyInfo });
  });
  return app;
}

describe('makeRequireKey', () => {
  it('returns 400 for an invalid key format', async () => {
    const app = makeApp(makeRequireKey(new Map()));
    const res = await request(app).get('/!!');
    assert.strictEqual(res.status, 400);
  });

  it('returns 404 for an unknown key', async () => {
    const app = makeApp(makeRequireKey(new Map()));
    const res = await request(app).get('/ZZZZ');
    assert.strictEqual(res.status, 404);
    assert.ok('error' in res.body);
  });

  it('calls next and populates res.locals for a valid key', async () => {
    const keys = new Map<string, KeyInfo>();
    keys.set('ACDF', makeKeyInfo('TestBrowser/1.0'));
    const app = makeApp(makeRequireKey(keys));
    const res = await request(app).get('/ACDF');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.key, 'ACDF');
    assert.strictEqual(res.body.hasInfo, true);
  });
});

describe('makeRequireMatchingAgent', () => {
  it('returns 400 for an invalid key format', async () => {
    const app = makeApp(makeRequireMatchingAgent(new Map()));
    const res = await request(app).get('/!!');
    assert.strictEqual(res.status, 400);
  });

  it('returns 404 for an unknown key', async () => {
    const app = makeApp(makeRequireMatchingAgent(new Map()));
    const res = await request(app).get('/ZZZZ').set('User-Agent', 'TestBrowser');
    assert.strictEqual(res.status, 404);
    assert.ok('error' in res.body);
  });

  it('returns 404 when user-agent does not match', async () => {
    const keys = new Map<string, KeyInfo>();
    keys.set('ACDF', makeKeyInfo('AgentA/1.0'));
    const app = makeApp(makeRequireMatchingAgent(keys));
    const res = await request(app).get('/ACDF').set('User-Agent', 'AgentB/1.0');
    assert.strictEqual(res.status, 404);
  });

  it('calls next and populates res.locals when key and user-agent match', async () => {
    const keys = new Map<string, KeyInfo>();
    keys.set('ACDF', makeKeyInfo('TestBrowser/1.0'));
    const app = makeApp(makeRequireMatchingAgent(keys));
    const res = await request(app).get('/ACDF').set('User-Agent', 'TestBrowser/1.0');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.key, 'ACDF');
    assert.strictEqual(res.body.hasInfo, true);
  });
});

describe('makeLimiter', () => {
  it('counts every address in an IPv6 /56 as one client', async () => {
    const app = express();
    app.get('/', makeLimiter(2), (_req, res) => res.send('ok'));
    const send = (ip: string) => request(app).get('/').set('CF-Connecting-IP', ip);

    assert.strictEqual((await send('2001:db8:1:ab00::1')).status, 200);
    assert.strictEqual((await send('2001:db8:1:ab01::2')).status, 200);
    assert.strictEqual((await send('2001:db8:1:abff::3')).status, 429);
    assert.strictEqual((await send('2001:db8:1:ac00::1')).status, 200);
  });
});

describe('requireXhr', () => {
  function makeXhrApp() {
    const app = express();
    app.post('/test', requireXhr, (_req, res) => res.json({ ok: true }));
    return app;
  }

  it('returns 403 when X-Requested-With header is absent', async () => {
    const res = await request(makeXhrApp()).post('/test');
    assert.strictEqual(res.status, 403);
  });

  it('returns 403 when X-Requested-With has wrong value', async () => {
    const res = await request(makeXhrApp()).post('/test').set('X-Requested-With', 'form');
    assert.strictEqual(res.status, 403);
  });

  it('calls next when X-Requested-With is XMLHttpRequest', async () => {
    const res = await request(makeXhrApp()).post('/test').set('X-Requested-With', 'XMLHttpRequest');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, { ok: true });
  });
});

describe('serveHtml', () => {
  it('injects lang="he" dir="rtl" and Vary: Accept-Language when locale is Hebrew', async () => {
    const viewsDir = path.resolve(import.meta.dirname, '..', 'client', 'views');
    const app = express();
    app.get('/', (_req, res, next) => {
      runWithLocale('he', () => {
        void serveHtml(viewsDir, 'upload.html', res, next, { nonce: 'test-nonce' });
      });
    });

    const res = await request(app).get('/');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /<html lang="he" dir="rtl">/);
    assert.match(res.headers.vary ?? '', /Accept-Language/i);
  });
});
