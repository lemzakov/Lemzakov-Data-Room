// Serves an image attached to a single-file page, at /<slug>/<name>.
//
// Reached from api/project.js, which checks for a project first and falls back
// here when the slug is an ordinary page. That reuses the existing
// /([^/]+)/(.*) route, so an image needs no route of its own and the page's own
// URL space stays the one namespace to reason about.
//
// The Blob store is private, so these bytes have no public URL of their own and
// every request comes through here. Access is re-derived from the PAGE's ACL on
// each request — there is no per-image access record to drift out of sync:
//
//   public page      -> anyone with the link, cacheable, revalidated by ETag
//   restricted page  -> Google sign-in + allow list; the browser may keep a
//                       copy but must revalidate (and so re-pass the ACL) on
//                       every use — never stored by a shared cache
//
// An unauthorized request is redirected exactly the way the page itself is, so
// opening an image URL directly walks the visitor through sign-in; inside an
// <img> the redirect simply yields a broken image, which is the correct outcome
// for someone who cannot see the page either.
//
// Speed. An image used to cost four strictly sequential round trips (project
// lookup, full image download into memory, ACL, session) before its first byte
// went out, and every reload re-downloaded the whole file. Now:
//   - the image download starts alongside the caller's project lookup, and
//     the ACL and session reads overlap it (see startPageAssetLookup),
//   - the body is STREAMED from the store to the client, never buffered,
//   - each response carries an ETag, so a reload is a bodiless 304 — and the
//     store itself is asked conditionally, so it does not send the body either.

const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const pageAssets = require('./page-assets');
const { isImageName } = pageAssets;
const { getAcl, isAllowed } = require('./access');
const { getSessionFromRequest } = require('./session');

// Public images: fresh for five minutes, then served from the browser's copy
// while it revalidates in the background. Re-uploading under the same name is
// the supported way to update an image, so freshness stays short; the ETag
// makes each revalidation a bodiless 304 when nothing changed.
const PUBLIC_CACHE = 'public, max-age=300, stale-while-revalidate=86400';
// Restricted images: a browser may keep the bytes but must ask (and pass the
// ACL) before every use; shared caches may not store them at all.
const PRIVATE_CACHE = 'private, no-cache';

// True when the path could name an image in a page's flat asset namespace —
// the exact shape an upload produces, image extension included.
function isAssetName(relPath) {
  return isImageName(String(relPath || ''));
}

function decodeName(relPath) {
  let name = String(relPath || '').trim().toLowerCase();
  try { name = decodeURIComponent(name); } catch {}
  return name;
}

// Strong, quoted ETag regardless of how the store formats it.
function formatEtag(etag) {
  const value = String(etag || '').trim();
  if (!value) return '';
  return /^(W\/)?"/.test(value) ? value : `"${value}"`;
}

// If-None-Match comparison (weak, as RFC 9110 requires for this header).
function etagMatches(header, etag) {
  if (!header || !etag) return false;
  if (header.trim() === '*') return true;
  const bare = (v) => v.trim().replace(/^W\//, '');
  const target = bare(etag);
  return header.split(',').some((candidate) => bare(candidate) === target);
}

// Marks a promise as handled so a speculative lookup that ends up unused (or
// fails before anyone awaits it) never raises an unhandled rejection. Awaiting
// the original promise still throws as normal.
function quiet(promise) {
  promise.catch(() => {});
  return promise;
}

// Releases an opened-but-unsent body so the store connection is not left
// dangling (a project won, or the visitor was redirected).
function discard(image) {
  if (image && image.stream && typeof image.stream.cancel === 'function') {
    image.stream.cancel().catch(() => {});
  }
}

// Starts the image lookup without writing anything. Returns null when the path cannot name an image (so nothing is
// looked up at all), otherwise a handle for sendPageAsset() — or cancel() it if
// the request turns out to be for something else.
function startPageAssetLookup(req, options = {}) {
  const {
    slug,
    relPath,
    assets = pageAssets,
    readAcl = getAcl,
    readSession = getSessionFromRequest
  } = options;
  // A percent-encoded name is decoded first; if decoding reveals a slash the
  // path is not a flat asset name and this declines it, as it would any other
  // nested path.
  const name = decodeName(relPath);
  if (!isAssetName(name)) return null;

  const ifNoneMatch = String((req.headers && req.headers['if-none-match']) || '');
  const image = quiet(typeof assets.openImage === 'function'
    ? assets.openImage(slug, name, { ifNoneMatch })
    : assets.readImage(slug, name).then((found) => found && {
      statusCode: 200, body: found.body, size: found.body.length, contentType: found.contentType, etag: ''
    }));
  let access = null;

  return {
    slug,
    name,
    ifNoneMatch,
    image,
    // The ACL and session reads start on first call — sendPageAsset calls it
    // before awaiting the image, so they overlap the image download — but not
    // before, so a request a project ends up answering never pays for them.
    // Without a session cookie the session read is free.
    access() {
      if (!access) {
        access = {
          acl: quiet(Promise.resolve().then(() => readAcl(slug))),
          session: quiet(Promise.resolve().then(() => readSession(req)))
        };
      }
      return access;
    },
    cancel() { image.then(discard, () => {}); }
  };
}

function redirectToAccess(res, slug, email) {
  res.statusCode = 302;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Location',
    email
      ? `/request-access?slug=${encodeURIComponent(slug)}`
      : `/api/auth/google/start?next=${encodeURIComponent('/' + slug)}`
  );
  res.end();
}

async function sendBody(res, image) {
  if (image.body) {
    res.end(image.body);
    return;
  }
  try {
    await pipeline(Readable.fromWeb(image.stream), res);
  } catch (error) {
    // Headers are already out, so a 500 is no longer possible — just make sure
    // the client sees a truncated response rather than a hung one.
    console.error('[asset] stream failed', { message: error.message });
    if (!res.destroyed && typeof res.destroy === 'function') res.destroy(error);
  }
}

// Answers the request from a lookup started by startPageAssetLookup. Returns
// true when it has answered, false when the path names no image on this page —
// the caller then decides what a miss means.
async function sendPageAsset(req, res, lookup) {
  if (!lookup) return false;
  const { slug } = lookup;
  const access = lookup.access();

  const image = await lookup.image;
  if (!image) return false;

  // Access mirrors the page. A miss above returned before the ACL mattered.
  let acl;
  try {
    acl = await access.acl;
  } catch (error) {
    discard(image);
    throw error;
  }
  const restricted = Boolean(acl && acl.protected);
  if (restricted) {
    let current;
    try {
      current = await access.session;
    } catch (error) {
      discard(image);
      throw error;
    }
    const email = current && current.session && current.session.email;
    if (!isAllowed(email, acl)) {
      discard(image);
      redirectToAccess(res, slug, email);
      return true;
    }
  }

  const etag = formatEtag(image.etag);
  res.setHeader('Cache-Control', restricted ? PRIVATE_CACHE : PUBLIC_CACHE);
  // The stored type is derived from the extension, never sniffed from the
  // bytes; tell the browser not to sniff either.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (etag) res.setHeader('ETag', etag);

  // Unchanged since the browser's copy: the store already said so (304), or it
  // sent a body whose ETag the browser holds anyway.
  if (image.statusCode === 304 || etagMatches(lookup.ifNoneMatch, etag)) {
    discard(image);
    res.statusCode = 304;
    res.end();
    return true;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', image.contentType);
  if (image.size != null) res.setHeader('Content-Length', String(image.size));
  if (req.method === 'HEAD') {
    discard(image);
    res.end();
    return true;
  }
  await sendBody(res, image);
  return true;
}

// One-shot form: start the lookups and answer. Returns true when it has
// answered, false when the path names no image on this page.
async function servePageAsset(req, res, options = {}) {
  return sendPageAsset(req, res, startPageAssetLookup(req, options));
}

module.exports = {
  PUBLIC_CACHE,
  PRIVATE_CACHE,
  isAssetName,
  formatEtag,
  etagMatches,
  startPageAssetLookup,
  sendPageAsset,
  servePageAsset
};
