#!/usr/bin/env node
/**
 * Checks the file storage the API uploads to (DO_SPACES_* variables; works for
 * any S3-compatible store: DigitalOcean Spaces, Neon Object Storage, R2, ...).
 *
 *   node scripts/storageCheck.js
 *   node scripts/storageCheck.js --origin https://cleaners.todscleaning.nl
 *   node scripts/storageCheck.js --set-cors https://cleaners.todscleaning.nl,https://admin.todscleaning.nl
 *
 * Run it with the same environment as the API (it reads .env). It prints
 * no secrets. It writes and deletes one tiny test object.
 */
require('dotenv').config();
const { GetBucketCorsCommand, PutBucketCorsCommand, ListObjectsV2Command, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { spaces, BUCKET, getSignedUploadUrl } = require('../src/config/storage');

const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const ok = (m) => console.log(`  OK    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); failed = true; };
const warn = (m) => console.log(`  WARN  ${m}`);
let failed = false;

(async () => {
  const endpoint = process.env.DO_SPACES_ENDPOINT || '';
  const region = process.env.DO_SPACES_REGION || '(unset, the API then signs for us-east-1)';
  console.log(`Endpoint: ${endpoint.replace(/^(https?:\/\/)[^.]+\./, '$1***.')}`);
  console.log(`Bucket:   ${BUCKET || '(unset)'}`);
  console.log(`Region:   ${region}\n`);

  console.log('1. Settings');
  for (const v of ['DO_SPACES_ENDPOINT', 'DO_SPACES_BUCKET', 'DO_SPACES_KEY', 'DO_SPACES_SECRET']) {
    process.env[v] ? ok(`${v} is set`) : bad(`${v} is missing`);
  }
  // Neon hosts look like <id>.storage.<x>.<region>.aws.neon.tech and need that region when signing.
  const fromHost = endpoint.match(/\.([a-z]{2}-[a-z]+-\d)\.aws\.neon\.tech/);
  if (fromHost) {
    process.env.DO_SPACES_REGION === fromHost[1]
      ? ok(`DO_SPACES_REGION matches the endpoint (${fromHost[1]})`)
      : bad(`DO_SPACES_REGION must be ${fromHost[1]} for this endpoint. A wrong region makes every upload fail with 403 SignatureDoesNotMatch`);
  }
  if (failed) return;

  console.log('\n2. Credentials and bucket');
  try {
    await spaces.send(new ListObjectsV2Command({ Bucket: BUCKET, MaxKeys: 1 }));
    ok('can list the bucket');
  } catch (e) {
    bad(`cannot reach the bucket: ${e.name} ${e.$metadata ? `(HTTP ${e.$metadata.httpStatusCode})` : ''} ${e.message}`);
    return;
  }

  console.log('\n3. CORS (browsers upload straight to the bucket)');
  const setList = arg('--set-cors');
  if (setList) {
    const origins = setList.split(',').map((o) => o.trim()).filter(Boolean);
    await spaces.send(new PutBucketCorsCommand({
      Bucket: BUCKET,
      CORSConfiguration: { CORSRules: [{ AllowedOrigins: origins, AllowedMethods: ['GET', 'PUT', 'HEAD'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3000 }] },
    }));
    ok(`CORS rule written for: ${origins.join(', ')}`);
  }
  try {
    const { CORSRules = [] } = await spaces.send(new GetBucketCorsCommand({ Bucket: BUCKET }));
    CORSRules.length
      ? CORSRules.forEach((r, i) => ok(`rule ${i + 1}: origins ${r.AllowedOrigins.join(', ')} | methods ${r.AllowedMethods.join(', ')}`))
      : bad('no CORS rule. Run again with --set-cors <origins>');
  } catch (e) {
    bad(`no CORS rule (${e.name}). Run again with --set-cors https://cleaners.todscleaning.nl,...`);
  }

  console.log('\n4. Upload the way the app does it');
  const origin = arg('--origin') || 'https://cleaners.todscleaning.nl';
  const key = `healthcheck/${Date.now()}.txt`;
  const url = await getSignedUploadUrl(key, 'text/plain');
  try {
    const pre = await fetch(url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type' } });
    const allow = pre.headers.get('access-control-allow-origin');
    allow === '*' || allow === origin ? ok(`browser pre-check passes for ${origin}`) : bad(`browser pre-check for ${origin} is refused (HTTP ${pre.status}); add the origin with --set-cors`);
    const put = await fetch(url, { method: 'PUT', body: 'ok', headers: { 'Content-Type': 'text/plain', Origin: origin } });
    if (put.ok) ok('test upload accepted');
    else bad(`test upload refused: HTTP ${put.status} ${(await put.text()).slice(0, 200)}`);
  } catch (e) {
    bad(`upload request failed: ${e.message}`);
  } finally {
    await spaces.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key })).catch(() => undefined);
  }
})().catch((e) => { console.error(e); failed = true; }).finally(() => {
  console.log(failed ? '\nSomething needs fixing (see FAIL above).' : '\nStorage looks good.');
  process.exit(failed ? 1 : 0);
});
