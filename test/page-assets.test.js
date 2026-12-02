const test = require('node:test');
const assert = require('node:assert');

const assets = require('../lib/page-assets');
const { servePageAsset, isAssetName } = require('../lib/asset-serve');

// A stand-in for lib/blob-storage with just the asset surface page-assets uses.
function fakeBlob(seed = {}) {
  const store = new Map(Object.entries(seed.files || {})); // "slug/name" -> Buffer
  return {
    store,
    enabled: seed.enabled !== false,
    blobEnabled() { return this.enabled; },
    async saveAsset(slug, name, body, contentType) {
      store.set(`${slug}/${name}`, { body, contentType });
      return true;
    },
    async readAsset(slug, name) {
      const found = store.get(`${slug}/${name}`);
      return found ? { body: found.body, contentType: found.contentType } : null;
    },
    async deleteAsset(slug, name) { return store.delete(`${slug}/${name}`); },
    async listAssets(slug) {
      return Array.from(store.keys())
        .filter((k) => k.startsWith(`${slug}/`))
        .map((k) => ({ name: k.slice(slug.length + 1), size: store.get(k).body.length, uploadedAt: '' }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
  };
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    ended: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(chunk) { this.body = chunk; this.ended = true; }
  };
}

// --- Names ------------------------------------------------------------------

test('normalizeAssetName lower-cases, cleans and keeps the extension', () => {
  assert.equal(assets.normalizeAssetName('Q3 Chart.PNG'), 'q3-chart.png');
  assert.equal(assets.normalizeAssetName('a  b__c.jpeg'), 'a-b__c.jpeg');
  assert.equal(assets.normalizeAssetName('logo.SVG'), 'logo.svg');
});

test('normalizeAssetName flattens any path it is handed', () => {
  // The asset namespace is flat per page, so a path is a name with junk on it —
  // and "../" must never escape the page's own prefix.
  assert.equal(assets.normalizeAssetName('charts/../q3.png'), 'q3.png');
  assert.equal(assets.normalizeAssetName('/etc/passwd.png'), 'passwd.png');
  assert.equal(assets.normalizeAssetName('C:\\pics\\shot.png'), 'shot.png');
});

test('normalizeAssetName falls back to the content type when the name has no extension', () => {
  assert.equal(assets.normalizeAssetName('hero', 'image/webp'), 'hero.webp');
  assert.equal(assets.normalizeAssetName('hero', 'image/jpeg; charset=binary'), 'hero.jpg');
});

test('normalizeAssetName rejects anything that is not an image', () => {
  assert.throws(() => assets.normalizeAssetName('payload.html'), /Unsupported image type/);
  assert.throws(() => assets.normalizeAssetName('script.js'), /Unsupported image type/);
  assert.throws(() => assets.normalizeAssetName('notes'), /Unsupported image type/);
  assert.throws(() => assets.normalizeAssetName('---.png'), /image name is required/);
});

test('assetPath and assetUrls point at the page own URL space', () => {
  assert.equal(assets.assetPath('Memo', 'chart.png'), '/memo/chart.png');
  assert.deepEqual(assets.assetUrls('memo', 'chart.png', { PAGE_DOMAINS: 'data.example.com' }), [
    'https://data.example.com/memo/chart.png'
  ]);
});

// --- Payload decoding -------------------------------------------------------

test('decodeImagePayload accepts base64 and base64 data: URIs', () => {
  const plain = assets.decodeImagePayload({ data: PNG.toString('base64') });
  assert.deepEqual(plain.buffer, PNG);

  const uri = assets.decodeImagePayload({ data: `data:image/png;base64,${PNG.toString('base64')}` });
  assert.deepEqual(uri.buffer, PNG);
  assert.equal(uri.contentType, 'image/png');
});

test('decodeImagePayload rejects junk and non-base64 data: URIs', () => {
  assert.throws(() => assets.decodeImagePayload({ data: '' }), /required/);
  assert.throws(() => assets.decodeImagePayload({ data: 'not base64!!' }), /must be base64/);
  assert.throws(
    () => assets.decodeImagePayload({ data: 'data:image/svg+xml,<svg/>' }),
    /Only base64 data: URIs/
  );
});

// --- Storage ----------------------------------------------------------------

test('saveImage stores the bytes and reports where to reference them', async () => {
  const blob = fakeBlob();
  const result = await assets.saveImage('Memo', 'Q3 Chart.PNG', { data: PNG.toString('base64') }, { blob });

  assert.equal(result.slug, 'memo');
  assert.equal(result.name, 'q3-chart.png');
  assert.equal(result.path, '/memo/q3-chart.png');
  assert.equal(result.size, PNG.length);
  // The served type comes from the extension, never from what the uploader said.
  assert.equal(result.contentType, 'image/png');
  assert.deepEqual(blob.store.get('memo/q3-chart.png').body, PNG);
});

test('saveImage ignores a content type that contradicts the extension', async () => {
  const blob = fakeBlob();
  const result = await assets.saveImage(
    'memo', 'chart.png', { data: PNG.toString('base64'), contentType: 'text/html' }, { blob }
  );
  assert.equal(result.contentType, 'image/png');
});

test('saveImage refuses an image over the size limit', async () => {
  const blob = fakeBlob();
  const big = Buffer.alloc(assets.MAX_IMAGE_BYTES + 1, 0x41);
  await assert.rejects(
    () => assets.saveImage('memo', 'big.png', { data: big.toString('base64') }, { blob }),
    /the limit is 4 MB/
  );
  assert.equal(blob.store.size, 0);
});

test('saveImage refuses to run without Blob rather than filling Redis', async () => {
  await assert.rejects(
    () => assets.saveImage('memo', 'c.png', { data: PNG.toString('base64') }, { blob: fakeBlob({ enabled: false }) }),
    /BLOB_READ_WRITE_TOKEN/
  );
});

test('saveImage requires a slug', async () => {
  await assert.rejects(
    () => assets.saveImage('', 'c.png', { data: PNG.toString('base64') }, { blob: fakeBlob() }),
    /slug is required/
  );
});

test('listImages returns every image with its path and URLs', async () => {
  const blob = fakeBlob();
  await assets.saveImage('memo', 'b.png', { data: PNG.toString('base64') }, { blob });
  await assets.saveImage('memo', 'a.png', { data: PNG.toString('base64') }, { blob });
  await assets.saveImage('other', 'c.png', { data: PNG.toString('base64') }, { blob });

  const images = await assets.listImages('memo', { blob });
  assert.deepEqual(images.map((i) => i.name), ['a.png', 'b.png']);
  assert.deepEqual(images.map((i) => i.path), ['/memo/a.png', '/memo/b.png']);
  assert.ok(images[0].urls.every((url) => url.endsWith('/memo/a.png')));
});

test('readImage refuses a nested path and reports a miss as null', async () => {
  const blob = fakeBlob();
  await assets.saveImage('memo', 'a.png', { data: PNG.toString('base64') }, { blob });
  assert.equal(await assets.readImage('memo', '../other/a.png', { blob }), null);
  assert.equal(await assets.readImage('memo', 'nope.png', { blob }), null);
  const found = await assets.readImage('memo', 'a.png', { blob });
  assert.deepEqual(found.body, PNG);
});

test('deleteImage removes one image; deleteAllImages clears the page', async () => {
  const blob = fakeBlob();
  await assets.saveImage('memo', 'a.png', { data: PNG.toString('base64') }, { blob });
  await assets.saveImage('memo', 'b.png', { data: PNG.toString('base64') }, { blob });

  assert.deepEqual(await assets.deleteImage('memo', 'a.png', { blob }), {
    slug: 'memo', name: 'a.png', deleted: true
  });
  assert.equal((await assets.deleteImage('memo', 'a.png', { blob })).deleted, false);

  assert.equal(await assets.deleteAllImages('memo', { blob }), 1);
  assert.equal(blob.store.size, 0);
});

// --- Publishing a page together with its images -----------------------------

test('attachImages uploads every image and remembers the name the caller used', async () => {
  const blob = fakeBlob();
  const uploads = await assets.attachImages('Memo', [
    { name: 'Q3 Chart.PNG', data: PNG.toString('base64') },
    { name: 'logo', data: PNG.toString('base64'), contentType: 'image/webp' }
  ], { blob });

  assert.deepEqual(uploads.map((u) => u.original), ['Q3 Chart.PNG', 'logo']);
  assert.deepEqual(uploads.map((u) => u.path), ['/memo/q3-chart.png', '/memo/logo.webp']);
  assert.equal(blob.store.size, 2);
});

test('attachImages is a no-op without images and rejects a malformed entry', async () => {
  const blob = fakeBlob();
  assert.deepEqual(await assets.attachImages('memo', undefined, { blob }), []);
  await assert.rejects(
    () => assets.attachImages('memo', ['chart.png'], { blob }),
    /must be an object/
  );
});

test('linkImagesInHtml repoints relative references at the stored path', () => {
  const uploads = [{ original: 'Q3 Chart.PNG', name: 'q3-chart.png', path: '/memo/q3-chart.png' }];
  const { html, rewritten } = assets.linkImagesInHtml(
    '<img src="Q3 Chart.PNG"><img src="./images/q3-chart.png">' +
    '<div style="background:url(q3-chart.png)"></div>',
    uploads
  );

  assert.equal(rewritten, 3);
  assert.equal(html.match(/\/memo\/q3-chart\.png/g).length, 3);
});

test('linkImagesInHtml leaves alone anything that already addresses something else', () => {
  const uploads = [{ original: 'chart.png', name: 'chart.png', path: '/memo/chart.png' }];
  const source = '<img src="/memo/chart.png">' +          // already correct
    '<img src="https://elsewhere.example/chart.png">' +    // another site
    '<img src="data:image/png;base64,AAAA">' +             // inline data
    '<p>chart.png is the file name</p>';                   // prose, not a reference
  const { html, rewritten } = assets.linkImagesInHtml(source, uploads);

  assert.equal(rewritten, 0);
  assert.equal(html, source);
});

test('linkImagesInHtml is idempotent, so republishing the same document is safe', () => {
  const uploads = [{ original: 'chart.png', name: 'chart.png', path: '/memo/chart.png' }];
  const once = assets.linkImagesInHtml('<img src="chart.png">', uploads);
  const twice = assets.linkImagesInHtml(once.html, uploads);

  assert.equal(once.rewritten, 1);
  assert.equal(twice.rewritten, 0);
  assert.equal(twice.html, once.html);
});

// --- Serving ----------------------------------------------------------------

test('isAssetName accepts only the shape an upload produces', () => {
  assert.equal(isAssetName('chart.png'), true);
  assert.equal(isAssetName('q3_chart-2.png'), true);
  assert.equal(isAssetName('nested/chart.png'), false);
  assert.equal(isAssetName(''), false);
  // Nothing that could address anything but a name inside the page's prefix.
  assert.equal(isAssetName('..'), false);
  assert.equal(isAssetName('.'), false);
  assert.equal(isAssetName('.hidden'), false);
  assert.equal(isAssetName('a b.png'), false);
});

test('servePageAsset declines a traversal attempt before it reaches the store', async () => {
  const res = fakeRes();
  let looked = 0;
  const served = await servePageAsset({ method: 'GET' }, res, {
    slug: 'memo',
    relPath: '..%2Facl%2Fmemo.json',
    assets: { readImage: async () => { looked += 1; return null; } },
    readAcl: async () => null,
    readSession: async () => null
  });
  assert.equal(served, false);
  assert.equal(looked, 0, 'the store is never asked about a name it could not have written');
});

test('servePageAsset serves a public page image with a short cache', async () => {
  const res = fakeRes();
  const served = await servePageAsset({ method: 'GET' }, res, {
    slug: 'memo',
    relPath: 'chart.png',
    assets: { readImage: async () => ({ body: PNG, contentType: 'image/png' }) },
    readAcl: async () => null,
    readSession: async () => null
  });

  assert.equal(served, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.headers['cache-control'], 'public, max-age=300, stale-while-revalidate=86400');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(res.body, PNG);
});

test('servePageAsset sends an unauthenticated visitor to sign in for a restricted page', async () => {
  const res = fakeRes();
  await servePageAsset({ method: 'GET' }, res, {
    slug: 'deck',
    relPath: 'chart.png',
    assets: { readImage: async () => ({ body: PNG, contentType: 'image/png' }) },
    readAcl: async () => ({ protected: true, allow: ['a@x.com'] }),
    readSession: async () => null
  });

  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /^\/api\/auth\/google\/start\?next=%2Fdeck$/);
  assert.equal(res.body, undefined, 'the bytes must not leak with the redirect');
});

test('servePageAsset sends a signed-in but unapproved visitor to request access', async () => {
  const res = fakeRes();
  await servePageAsset({ method: 'GET' }, res, {
    slug: 'deck',
    relPath: 'chart.png',
    assets: { readImage: async () => ({ body: PNG, contentType: 'image/png' }) },
    readAcl: async () => ({ protected: true, allow: ['a@x.com'] }),
    readSession: async () => ({ session: { email: 'nobody@x.com' } })
  });

  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/request-access?slug=deck');
});

test('servePageAsset serves an approved visitor and makes every reuse re-pass the ACL', async () => {
  const res = fakeRes();
  await servePageAsset({ method: 'GET' }, res, {
    slug: 'deck',
    relPath: 'chart.png',
    assets: { readImage: async () => ({ body: PNG, contentType: 'image/png' }) },
    readAcl: async () => ({ protected: true, allow: ['a@x.com'] }),
    readSession: async () => ({ session: { email: 'a@x.com' } })
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'private, no-cache');
  assert.deepEqual(res.body, PNG);
});

test('servePageAsset answers HEAD without a body and declines a miss', async () => {
  const head = fakeRes();
  await servePageAsset({ method: 'HEAD' }, head, {
    slug: 'memo',
    relPath: 'chart.png',
    assets: { readImage: async () => ({ body: PNG, contentType: 'image/png' }) },
    readAcl: async () => null,
    readSession: async () => null
  });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-length'], String(PNG.length));
  assert.equal(head.body, undefined);

  const miss = fakeRes();
  const served = await servePageAsset({ method: 'GET' }, miss, {
    slug: 'memo',
    relPath: 'gone.png',
    assets: { readImage: async () => null },
    readAcl: async () => null,
    readSession: async () => null
  });
  assert.equal(served, false, 'a miss leaves the response for the caller to handle');
  assert.equal(miss.ended, false);
});

// --- Performance: streaming, ETags, parallel lookups, batched writes --------

const { Readable } = require('stream');
const { PassThrough } = require('stream');
const {
  startPageAssetLookup, sendPageAsset, formatEtag, etagMatches
} = require('../lib/asset-serve');

// A blob fake that exposes the streaming/conditional surface lib/blob-storage has.
function streamingBlob(files = {}) {
  const calls = { open: [], cancelled: 0 };
  return {
    calls,
    blobEnabled: () => true,
    async openAsset(slug, name, { ifNoneMatch } = {}) {
      calls.open.push({ slug, name, ifNoneMatch });
      const body = files[`${slug}/${name}`];
      if (!body) return null;
      const etag = `"etag-${name}"`;
      if (ifNoneMatch === etag) return { statusCode: 304, stream: null, etag, size: null, contentType: '' };
      const stream = Readable.toWeb(Readable.from([body]));
      const cancel = stream.cancel.bind(stream);
      stream.cancel = (...a) => { calls.cancelled += 1; return cancel(...a); };
      return { statusCode: 200, stream, etag, size: body.length, contentType: 'application/octet-stream' };
    }
  };
}

// A response that is a real writable stream, so the body can be piped to it.
function streamRes() {
  const res = new PassThrough();
  res.statusCode = 0;
  res.headers = {};
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.collected = () => Buffer.concat(chunks);
  return res;
}

test('openImage refuses non-image names before touching the store', async () => {
  const blob = streamingBlob({ 'memo/data.json': Buffer.from('{}') });
  assert.equal(await assets.openImage('memo', 'data.json', {}, { blob }), null);
  assert.equal(await assets.openImage('memo', '../x.png', {}, { blob }), null);
  assert.equal(blob.calls.open.length, 0);
});

test('openImage reports the extension-derived type, not the stored one', async () => {
  const blob = streamingBlob({ 'memo/a.png': PNG });
  const found = await assets.openImage('memo', 'a.png', {}, { blob });
  assert.equal(found.statusCode, 200);
  assert.equal(found.contentType, 'image/png');
  assert.equal(found.size, PNG.length);
});

test('a public image is streamed with an ETag and Content-Length', async () => {
  const blob = streamingBlob({ 'memo/chart.png': PNG });
  const res = streamRes();
  const served = await servePageAsset({ method: 'GET', headers: {} }, res, {
    slug: 'memo',
    relPath: 'chart.png',
    assets: { openImage: (s, n, o) => assets.openImage(s, n, o, { blob }) },
    readAcl: async () => null,
    readSession: async () => null
  });
  assert.equal(served, true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.etag, '"etag-chart.png"');
  assert.equal(res.headers['content-length'], String(PNG.length));
  assert.equal(res.headers['content-type'], 'image/png');
  assert.deepEqual(res.collected(), PNG);
});

test('a revalidation with a matching ETag gets a bodiless 304 — and the store sends no body either', async () => {
  const blob = streamingBlob({ 'memo/chart.png': PNG });
  const res = fakeRes();
  await servePageAsset({ method: 'GET', headers: { 'if-none-match': '"etag-chart.png"' } }, res, {
    slug: 'memo',
    relPath: 'chart.png',
    assets: { openImage: (s, n, o) => assets.openImage(s, n, o, { blob }) },
    readAcl: async () => null,
    readSession: async () => null
  });
  assert.equal(res.statusCode, 304);
  assert.equal(res.body, undefined);
  assert.equal(blob.calls.open[0].ifNoneMatch, '"etag-chart.png"', 'the store is asked conditionally');
});

test('a 304 is never handed to a visitor the restricted page does not allow', async () => {
  const blob = streamingBlob({ 'deck/chart.png': PNG });
  const res = fakeRes();
  await servePageAsset({ method: 'GET', headers: { 'if-none-match': '"etag-chart.png"' } }, res, {
    slug: 'deck',
    relPath: 'chart.png',
    assets: { openImage: (s, n, o) => assets.openImage(s, n, o, { blob }) },
    readAcl: async () => ({ protected: true, allow: ['a@x.com'] }),
    readSession: async () => ({ session: { email: 'revoked@x.com' } })
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/request-access?slug=deck');
});

test('a redirected visitor never leaves the image stream open', async () => {
  const blob = streamingBlob({ 'deck/chart.png': PNG });
  const res = fakeRes();
  await servePageAsset({ method: 'GET', headers: {} }, res, {
    slug: 'deck',
    relPath: 'chart.png',
    assets: { openImage: (s, n, o) => assets.openImage(s, n, o, { blob }) },
    readAcl: async () => ({ protected: true, allow: [] }),
    readSession: async () => null
  });
  assert.equal(res.statusCode, 302);
  assert.equal(blob.calls.cancelled, 1);
});

test('the image download overlaps the ACL and session reads instead of waiting on them', async () => {
  const order = [];
  const gate = (label, value, ms) => new Promise((r) => {
    order.push(`start:${label}`);
    setTimeout(() => { order.push(`end:${label}`); r(value); }, ms);
  });
  const res = fakeRes();
  await servePageAsset({ method: 'GET', headers: {} }, res, {
    slug: 'deck',
    relPath: 'chart.png',
    assets: { openImage: () => gate('image', { statusCode: 200, body: PNG, size: PNG.length, contentType: 'image/png', etag: '' }, 20) },
    readAcl: () => gate('acl', { protected: true, allow: ['a@x.com'] }, 5),
    readSession: () => gate('session', { session: { email: 'a@x.com' } }, 5)
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(order.slice(0, 3).sort(), ['start:acl', 'start:image', 'start:session']);
});

test('a lookup that a project wins is cancelled and never reads the ACL', async () => {
  const blob = streamingBlob({ 'site/logo.png': PNG });
  let aclReads = 0;
  const lookup = startPageAssetLookup({ headers: {} }, {
    slug: 'site',
    relPath: 'logo.png',
    assets: { openImage: (s, n, o) => assets.openImage(s, n, o, { blob }) },
    readAcl: async () => { aclReads += 1; return null; },
    readSession: async () => null
  });
  lookup.cancel();
  await lookup.image;
  await new Promise((r) => setImmediate(r));
  assert.equal(aclReads, 0);
  assert.equal(blob.calls.cancelled, 1);
  assert.equal(startPageAssetLookup({ headers: {} }, { slug: 'site', relPath: 'index.html' }), null,
    'a non-image path starts no lookup at all');
  assert.equal(await sendPageAsset({}, fakeRes(), null), false);
});

test('ETag helpers quote bare values and compare weakly', () => {
  assert.equal(formatEtag('abc'), '"abc"');
  assert.equal(formatEtag('"abc"'), '"abc"');
  assert.equal(formatEtag(''), '');
  assert.equal(etagMatches('W/"abc", "x"', '"abc"'), true);
  assert.equal(etagMatches('*', '"abc"'), true);
  assert.equal(etagMatches('"nope"', '"abc"'), false);
  assert.equal(etagMatches('', '"abc"'), false);
});

test('attachImages validates every image before storing any', async () => {
  const blob = fakeBlob();
  await assert.rejects(
    () => assets.attachImages('memo', [
      { name: 'ok.png', data: PNG.toString('base64') },
      { name: 'bad.exe', data: PNG.toString('base64') }
    ], { blob }),
    /Image "bad\.exe": Unsupported image type/
  );
  assert.equal(blob.store.size, 0, 'nothing is half-stored');
});

test('attachImages uploads in parallel and writes a repeated name once', async () => {
  let inFlight = 0;
  let peak = 0;
  let writes = 0;
  const blob = {
    blobEnabled: () => true,
    async saveAsset() {
      writes += 1;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
    }
  };
  const data = PNG.toString('base64');
  const uploads = await assets.attachImages('memo', [
    { name: 'a.png', data }, { name: 'b.png', data }, { name: 'c.png', data },
    { name: 'd.png', data }, { name: 'A.PNG', data }
  ], { blob });
  assert.ok(peak > 1, `uploads ran concurrently (peak ${peak})`);
  assert.equal(writes, 4, 'a.png and A.PNG are the same stored image');
  assert.deepEqual(uploads.map((u) => u.original), ['a.png', 'b.png', 'c.png', 'd.png', 'A.PNG']);
  assert.equal(uploads[4].path, '/memo/a.png');
});

test('mapLimit caps concurrency and preserves order', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await assets.mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight -= 1;
    return n * 2;
  });
  assert.equal(peak, 3);
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14]);
});

test('linkImagesInHtml never reads "$" in a target path as a replacement pattern', () => {
  const { html } = assets.linkImagesInHtml('<img src="a.png">', [{ original: 'a.png', name: 'a.png', path: '/x$&y/a.png' }]);
  assert.equal(html, '<img src="/x$&y/a.png">');
});

test('deleteAllImages removes a page\'s images in one batched call', async () => {
  const batches = [];
  const blob = {
    blobEnabled: () => true,
    listAssets: async () => [{ name: 'a.png' }, { name: 'b.png' }],
    deleteAssets: async (slug, names) => { batches.push([slug, names]); },
    deleteAsset: async () => { throw new Error('per-image delete should not be used'); }
  };
  assert.equal(await assets.deleteAllImages('memo', { blob }), 2);
  assert.deepEqual(batches, [['memo', ['a.png', 'b.png']]]);
});

test('readRawBody refuses an oversized body without reading it all', async () => {
  const { readRawBody } = require('../lib/http');
  await assert.rejects(
    () => readRawBody({ headers: { 'content-length': '999' }, [Symbol.asyncIterator]: async function* () { throw new Error('read'); } }, { maxBytes: 10 }),
    (err) => err.statusCode === 413
  );
  let pulled = 0;
  const req = {
    headers: {},
    async *[Symbol.asyncIterator]() { for (let i = 0; i < 100; i++) { pulled += 1; yield Buffer.alloc(4); } }
  };
  await assert.rejects(() => readRawBody(req, { maxBytes: 10 }), (err) => err.statusCode === 413);
  assert.ok(pulled < 5, 'stopped as soon as the limit was passed');
  const ok = await readRawBody({ headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from('ab'); yield Buffer.from('c'); } }, { maxBytes: 10 });
  assert.equal(ok.toString(), 'abc');
});
