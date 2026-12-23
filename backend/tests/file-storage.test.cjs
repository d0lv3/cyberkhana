// Uploads and downloads with the private bucket, against a stand-in for R2 that
// recomputes every request's AWS signature instead of trusting it. No database.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-uploads-'));
const keys = { id: 'test-key-id', secret: 'test-secret' };
process.env.UPLOADS_DIR = uploads;
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.LOG_LEVEL = 'error';

const express = require('express');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');

/* ── The stand-in bucket ── */
const bucket = new Map();
let failing = () => false;
const seen = [];
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const strict = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function verify(req) {
  const url = new URL(req.url, 'http://x');
  const query = url.searchParams;
  const signedLink = query.has('X-Amz-Signature');
  const header = /Credential=([^,]+), ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]+)/.exec(req.headers.authorization || '') || [];
  const [credential, signedHeaders, signature] = signedLink
    ? [query.get('X-Amz-Credential'), query.get('X-Amz-SignedHeaders'), query.get('X-Amz-Signature')] : header.slice(1);
  if (!credential) return 'no signature';
  const [id, day, region, service] = credential.split('/');
  const date = signedLink ? query.get('X-Amz-Date') : req.headers['x-amz-date'];
  const canonicalPath = decodeURIComponent(url.pathname).split('/').map(strict).join('/');
  const canonicalQuery = [...query].filter(([k]) => k !== 'X-Amz-Signature').map(([k, v]) => `${strict(k)}=${strict(v)}`).sort().join('&');
  const headers = signedHeaders.split(';').map((h) => `${h}:${String(req.headers[h]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const payload = signedLink ? 'UNSIGNED-PAYLOAD' : req.headers['x-amz-content-sha256'];
  const request = [req.method, canonicalPath, canonicalQuery, headers, signedHeaders, payload].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, crypto.createHash('sha256').update(request).digest('hex')].join('\n');
  const key = [day, region, service, 'aws4_request'].reduce(hmac, `AWS4${keys.secret}`);
  if (id !== keys.id || hmac(key, toSign).toString('hex') !== signature) return 'SignatureDoesNotMatch';
  if (signedLink) {
    const issued = Date.parse(date.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'));
    if (Date.now() > issued + Number(query.get('X-Amz-Expires')) * 1000) return 'expired';
  }
  return null;
}

const r2 = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c)).on('end', () => {
    const problem = verify(req);
    const key = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    seen.push({ method: req.method, key, length: req.headers['content-length'], chunked: req.headers['transfer-encoding'] });
    if (problem) { res.writeHead(403).end(problem); return; }
    if (failing(req, key)) { res.writeHead(400).end('refused'); return; }
    if (req.method === 'PUT') {
      const body = Buffer.concat(chunks);
      const etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
      bucket.set(key, { body, etag, type: req.headers['content-type'], disposition: req.headers['content-disposition'] });
      res.writeHead(200, { etag }).end(); return;
    }
    if (req.method === 'DELETE') { bucket.delete(key); res.writeHead(204).end(); return; }
    const found = bucket.get(key);
    if (!found) { res.writeHead(404).end(); return; }
    res.writeHead(200, { etag: found.etag, 'content-length': found.body.length, 'content-type': found.type, 'content-disposition': found.disposition });
    res.end(req.method === 'HEAD' ? undefined : found.body);
  });
});

/* ── The app: the real routes, real sign-in check and real upload handlers ── */
let base, cookie, r2Url;
const servers = [];
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => { servers.push(server); resolve(`http://127.0.0.1:${server.address().port}`); }));
const send = (route, field, files) => {
  const form = new FormData();
  for (const [name, body, type] of files) form.append(field, new Blob([body], { type }), name);
  return fetch(`${base}${route}`, { method: 'POST', body: form });
};
const open = (url, signedIn = true) => fetch(`${base}${url}`, { redirect: 'manual', headers: signedIn ? { cookie } : {} });
const onDisk = () => fs.readdirSync(uploads).sort();
const tool = (...args) => new Promise((resolve) => execFile(process.execPath, [path.join(__dirname, '../dist/scripts/moveUploads.js'), ...args],
  { env: process.env }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr })));

before(async () => {
  r2Url = await listen(r2);
  Object.assign(process.env, { R2_ENDPOINT: r2Url, R2_BUCKET: 'private-test', R2_ACCESS_KEY_ID: keys.id, R2_SECRET_ACCESS_KEY: keys.secret });
  const controllers = require('../dist/controllers/challengeController.js');
  const app = express();
  app.use(cookieParser());
  app.use('/api', require('../dist/routes/uploads.js').default);
  app.use((req, _res, next) => { req.user = { userId: 'admin', role: 'admin' }; next(); });
  app.post('/pdf', controllers.uploadWriteupPdfController);
  app.post('/files', controllers.uploadChallengeFilesController);
  base = await listen(http.createServer(app));
  cookie = `token=${jwt.sign({ userId: 'u1', role: 'user', universityCode: 'A' }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
});
after(() => { servers.forEach((s) => { s.closeAllConnections(); s.close(); }); fs.rmSync(uploads, { recursive: true, force: true }); });

test('an upload goes to the bucket, leaves nothing on the server and downloads intact', async () => {
  const body = crypto.randomBytes(3 * 1024 * 1024);
  const res = await send('/files', 'files', [['disk image.zip', body, 'application/zip'], ['notes.txt', 'hello', 'text/plain']]);
  const { files } = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(files.map((f) => f.name), ['disk image.zip', 'notes.txt']);
  assert.match(files[0].url, /^\/api\/uploads\/disk%20image-[0-9a-f]{12}\.zip$/);
  assert.deepEqual(onDisk(), []);
  assert.equal(bucket.size, 2);
  assert.ok([...bucket.keys()].every((k) => k.startsWith('/private-test/platform/')));
  const put = seen.find((s) => s.method === 'PUT' && s.key.includes('disk image'));
  assert.equal(put.length, String(body.length), 'R2 needs a length up front');
  assert.equal(put.chunked, undefined);

  const link = await open(files[0].url);
  assert.equal(link.status, 302);
  assert.equal(link.headers.get('cache-control'), 'private, no-store');
  const target = new URL(link.headers.get('location'));
  assert.equal(target.searchParams.get('X-Amz-Expires'), '3600');
  const file = await fetch(target);
  assert.equal(file.status, 200);
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(body));
  assert.equal(file.headers.get('content-disposition'), `attachment; filename="disk_image.zip"; filename*=UTF-8''disk%20image.zip`);
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
});

test('a writeup PDF is stored the same way, and only PDFs are accepted', async () => {
  const good = await send('/pdf', 'pdf', [['writeup.pdf', '%PDF-1.7 x', 'application/pdf']]);
  const saved = await good.json();
  assert.equal(good.status, 200);
  assert.equal(saved.name, 'writeup.pdf');
  assert.equal(await (await fetch((await open(saved.url)).headers.get('location'))).text(), '%PDF-1.7 x');
  assert.equal((await send('/pdf', 'pdf', [['a.txt', 'x', 'text/plain']])).status, 400);
  assert.deepEqual(onDisk(), []);
});

test('downloads need a signed-in account, and a link cannot be altered or outlive its hour', async () => {
  const { files } = await (await send('/files', 'files', [['secret.txt', 's', 'text/plain']])).json();
  assert.equal((await open(files[0].url, false)).status, 401);
  assert.equal((await open(files[0].url.replace('/uploads/', '/download/'), false)).status, 401);
  assert.equal((await open(files[0].url.replace('/uploads/', '/download/'))).status, 302);
  const link = new URL((await open(files[0].url)).headers.get('location'));
  const altered = new URL(link); altered.searchParams.set('X-Amz-Expires', '604800');
  assert.equal((await fetch(altered)).status, 403);
  const other = new URL(link); other.pathname = other.pathname.replace('secret', 'secret2');
  assert.equal((await fetch(other)).status, 403);
  const { signedDownloadUrl } = require('../dist/utils/objectStorage.js');
  const brief = await signedDownloadUrl('x.txt', 1);
  await new Promise((r) => setTimeout(r, 2100));
  assert.equal(await (await fetch(brief)).text(), 'expired');
});

test('names with spaces, symbols and Arabic survive the round trip', async () => {
  for (const name of ['a b (1).zip', "it's+100% [x]&y=z~.tar.gz", 'ملف التحدي.pcap']) {
    const { files } = await (await send('/files', 'files', [[name, name, 'application/octet-stream']])).json();
    assert.equal(files[0].name, name);
    const res = await fetch((await open(files[0].url)).headers.get('location'));
    assert.equal(res.status, 200, name);
    assert.equal(await res.text(), name);
  }
});

test('if the bucket refuses one file, the upload fails and nothing is left behind', async () => {
  const before = bucket.size;
  failing = (req, key) => req.method === 'PUT' && key.includes('bad');
  const res = await send('/files', 'files', [['good.txt', '1', 'text/plain'], ['bad.txt', '2', 'text/plain']]);
  failing = () => false;
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /could not be saved/);
  assert.equal(bucket.size, before);
  assert.deepEqual(onDisk(), []);
});

test('only files directly in the uploads folder can be asked for', async () => {
  const outside = path.join(path.dirname(uploads), 'ck-outside.txt');
  fs.writeFileSync(outside, 'private'); fs.writeFileSync(path.join(uploads, '.env'), 'SECRET=1');
  for (const url of ['/api/uploads/..%2Fck-outside.txt', '/api/uploads/..%5Cck-outside.txt', '/api/download/../../ck-outside.txt', '/api/uploads/.env', '/api/uploads/..', '/api/uploads/']) {
    const res = await open(url);
    // Either refused, or looked up by its bare name inside our own folder of the bucket.
    if (res.status === 302) assert.equal(new URL(res.headers.get('location')).pathname, '/private-test/platform/ck-outside.txt', url);
    else assert.equal(res.status, 404, url);
    assert.doesNotMatch(await res.text(), /^private|SECRET/);
  }
  fs.rmSync(outside); fs.rmSync(path.join(uploads, '.env'));
});

test('files already on the server keep working before, during and after the move', async () => {
  const old = { 'old-handout.zip': crypto.randomBytes(50000), 'ملف قديم-0123456789ab.pdf': Buffer.from('%PDF old'), 'files (2).zip': Buffer.from('two') };
  for (const [name, body] of Object.entries(old)) fs.writeFileSync(path.join(uploads, name), body);
  const read = async (name) => { const r = await open(`/api/uploads/${encodeURIComponent(name)}`); return Buffer.from(await (r.status === 302 ? await fetch(r.headers.get('location')) : r).arrayBuffer()); };
  const all = async () => { for (const [name, body] of Object.entries(old)) assert.ok((await read(name)).equals(body), name); };
  const direct = await open('/api/uploads/old-handout.zip');
  assert.equal(direct.status, 200);
  assert.match(direct.headers.get('content-disposition'), /^attachment/);
  assert.equal(direct.headers.get('cache-control'), 'private, no-store');

  const start = bucket.size;
  const report = await tool();
  assert.equal(report.code, 0); assert.match(report.out, /3 files.*\n0 safely in the bucket, 3 not/); assert.equal(bucket.size, start);
  const early = await tool('--delete-local');
  assert.match(early.out, /0 deleted/); assert.equal(onDisk().length, 3, 'never deletes what is not stored');

  const copied = await tool('--copy');
  assert.equal(copied.code, 0, copied.out); assert.match(copied.out, /3 safely in the bucket, 0 not\n3 copied now/);
  assert.equal(onDisk().length, 3); await all();
  assert.match(bucket.get('/private-test/platform/ملف قديم-0123456789ab.pdf').disposition, /filename\*=UTF-8''%D9%85%D9%84%D9%81%20%D9%82%D8%AF%D9%8A%D9%85\.pdf$/);
  assert.match((await tool('--copy')).out, /0 copied now/);

  const damaged = bucket.get('/private-test/platform/files (2).zip');
  bucket.set('/private-test/platform/files (2).zip', { ...damaged, body: Buffer.from('tw!'), etag: '"00"' });
  const removed = await tool('--delete-local');
  assert.match(removed.out, /2 deleted/); assert.deepEqual(onDisk(), ['files (2).zip'], 'keeps the file whose copy is damaged');
  await tool('--copy', '--delete-local');
  assert.deepEqual(onDisk(), []); await all();
});

test('without keys everything stays on the local disk', async () => {
  const script = `const {storeUploads}=require('./dist/utils/fileUpload.js');const o=require('./dist/utils/objectStorage.js');
    const f=require('path').join(process.env.UPLOADS_DIR,'local.txt');require('fs').writeFileSync(f,'x');
    storeUploads([{filename:'local.txt',path:f,originalname:'local.txt'}]).then(()=>console.log(o.objectStorageEnabled(),require('fs').existsSync(f)))`;
  const run = (env) => new Promise((resolve) => execFile(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env }, (_e, out, err) => resolve(out + err)));
  const env = { ...process.env }; for (const k of Object.keys(env)) if (k.startsWith('R2_')) delete env[k];
  assert.match(await run(env), /false true/);
  const partial = await run({ ...env, R2_BUCKET: 'only-this' });
  assert.match(partial, /false true/);
  assert.match(partial, /storage\.incomplete_config/);
  assert.equal((await tool()).code, 0);
});
