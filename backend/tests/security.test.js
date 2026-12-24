/**
 * Security regressions: outbound request safety, hostile input, and the
 * response headers the browser relies on.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const axios = require('axios');
const Database = require('better-sqlite3');
const request = require('supertest');

const { createTestApp, signIn, as } = require('./helpers');

let ctx;
let token;
let urlSafety;
let scraper;

beforeAll(async () => {
  ctx = createTestApp();
  token = (await signIn(request, ctx.app)).token;
  urlSafety = require('../src/services/urlSafety');
  scraper = require('../src/services/scraper');
});

afterAll(() => ctx.cleanup());

describe('requests to user-supplied URLs', () => {
  let server;
  let port;
  let hits;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url);
      const to = new URL(req.url, 'http://x').searchParams.get('to');
      if (to) return res.writeHead(302, { Location: to }).end();
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>Internal</title><main>internal secret</main>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  beforeEach(() => { hits = []; });
  afterEach(() => { delete process.env.ALLOW_PRIVATE_NETWORK_TARGETS; });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1', '2002:7f00:1::', 'not-an-ip',
  ])('treats %s as not public', (address) => {
    expect(urlSafety.isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '2a00:1450:4001::1'])(
    'treats %s as public',
    (address) => expect(urlSafety.isPublicAddress(address)).toBe(true)
  );

  it.each([
    'file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)', 'http://2130706433/',
    'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest',
  ])('refuses %s', (url) => {
    expect(() => urlSafety.assertFetchableUrl(url)).toThrow(urlSafety.UnsafeUrlError);
  });

  it('never connects to an internal service, by address or by name', async () => {
    for (const host of ['127.0.0.1', 'localhost']) {
      const url = `http://${host}:${port}/`;
      await expect(scraper.scrapeWithProvider('direct', url)).rejects.toThrow(/internal network/);
      await expect(scraper.scrapePdf(`${url}a.pdf`)).rejects.toThrow(/internal network/);
      expect(await scraper.isPdfUrl(url)).toBe(false);
    }
    expect(hits).toEqual([]);
  });

  it.each(['127.0.0.1', 'localhost'])('does not follow a redirect to %s', async (host) => {
    // Stand in for a public site: this one name resolves to the test server,
    // and everything after it goes through the real guard.
    const options = urlSafety.safeRequestOptions(5000);
    const { lookup } = options;
    options.lookup = (name, opts, cb) =>
      name === 'public.test'
        ? cb(null, opts.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4)
        : lookup(name, opts, cb);

    const target = encodeURIComponent(`http://${host}:${port}/secret`);
    await expect(
      axios.get(`http://public.test:${port}/?to=${target}`, options)
    ).rejects.toThrow(/internal network/);
    expect(hits).toHaveLength(1);
  });

  it('can be opened up for intranet monitoring', async () => {
    process.env.ALLOW_PRIVATE_NETWORK_TARGETS = 'true';
    const { contentText } = await scraper.scrapeWithProvider('direct', `http://127.0.0.1:${port}/`);
    expect(contentText).toContain('internal secret');
  });
});

describe('website URLs', () => {
  const bad = ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', ['https://a.com'], { a: 1 }];

  it.each(bad)('rejects %s', async (url) => {
    const res = await as(request(ctx.app).post('/api/websites'), token).send({ url });
    expect(res.status).toBe(400);
  });

  it('skips them in a bulk import and a spreadsheet', async () => {
    const bulk = await as(request(ctx.app).post('/api/websites/bulk'), token).send({
      websites: [null, ...bad.map((url) => ({ url })), { url: 'https://example.com/ok', name: { a: 1 } }],
    });
    expect(bulk.body).toMatchObject({ added: 1, skipped: bad.length + 1 });

    const csv = 'URL\nhttps://example.com/csv\njavascript:alert(1)\n';
    const sheet = await as(request(ctx.app).post('/api/upload'), token).attach('file', Buffer.from(csv), 'a.csv');
    expect(sheet.body.websites.map((w) => w.url)).toEqual(['https://example.com/csv']);
  });
});

describe('malformed requests', () => {
  // Both used to throw inside an async handler, which ended the process.
  it('answers rather than crashing', async () => {
    const scan = await as(request(ctx.app).post('/api/scans'), token).send({ websiteIds: [{}] });
    expect(scan.status).toBe(400);

    const pdf = await as(request(ctx.app).get('/api/scans/export-pdf?ids=1&ids=2'), token);
    expect(pdf.status).toBe(200);
  });

  it('forwards a rejected async handler to the error handler', async () => {
    const { asyncHandler } = require('../src/middleware/asyncHandler');
    const boom = new Error('boom');
    const caught = await new Promise((resolve) => {
      asyncHandler(async () => { throw boom; })({}, {}, resolve);
    });
    expect(caught).toBe(boom);
  });

  it('does not let a negative limit lift the page size', async () => {
    const res = await as(request(ctx.app).get('/api/scans?limit=-1&offset=-5'), token);
    expect(res.body).toMatchObject({ limit: 1, offset: 0 });
  });

  it('answers 401 before reading a large body', async () => {
    const res = await request(ctx.app).post('/api/websites/bulk')
      .set('Content-Type', 'application/json').send('{not json');
    expect(res.status).toBe(401);
  });

  it('reports a rejected upload as the client\'s error', async () => {
    const wrongType = await as(request(ctx.app).post('/api/upload'), token)
      .attach('file', Buffer.from('x'), 'a.exe');
    expect(wrongType.status).toBe(400);
    const wrongField = await as(request(ctx.app).post('/api/upload'), token)
      .attach('other', Buffer.from('x'), 'a.csv');
    expect(wrongField.status).toBe(400);
  });
});

describe('restoring a hostile backup', () => {
  it('refuses a view standing in for a table', async () => {
    const file = path.join(os.tmpdir(), `wm-hostile-${process.pid}.db`);
    const exported = await as(request(ctx.app).get('/api/database/export'), token)
      .buffer(true)
      .parse((res, done) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
    fs.writeFileSync(file, exported.body);
    const db = new Database(file);
    db.pragma('foreign_keys = OFF');
    db.exec(`ALTER TABLE schedules RENAME TO real_schedules;
             CREATE VIEW schedules AS SELECT * FROM real_schedules;`);
    db.pragma('journal_mode = DELETE');
    db.close();

    try {
      const res = await as(
        request(ctx.app).post('/api/database/import?confirm=replace-all-data'), token
      ).attach('file', file);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not an ordinary table/);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});

describe('what the public sees', () => {
  it('sends a CSP that works over plain HTTP too', async () => {
    const res = await request(ctx.app).get('/api/health');
    const csp = res.headers['content-security-policy'];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).not.toContain('upgrade-insecure-requests');
    expect(res.body).not.toHaveProperty('llmBaseUrl');
  });

  it('grants no origin cross-origin access by default', async () => {
    const res = await request(ctx.app).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('production configuration', () => {
  it.each([
    ['JWT_SECRET', 'change-me-in-production'],
    ['AUTH_PASSWORD', 'change-me'],
  ])('refuses to start with the example %s', (key, value) => {
    const { assertSecureConfig } = require('../src/services/accountService');
    const saved = { NODE_ENV: process.env.NODE_ENV, [key]: process.env[key] };
    Object.assign(process.env, { NODE_ENV: 'production', [key]: value });
    try {
      expect(() => assertSecureConfig()).toThrow(/Refusing to start/);
    } finally {
      Object.assign(process.env, saved);
    }
  });
});

it('runs pdf.js without code generation', () => {
  const pdfjs = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
  expect(pdfjs.isEvalSupported).toBe(false);
});
