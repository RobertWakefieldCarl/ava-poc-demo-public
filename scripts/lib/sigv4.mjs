'use strict';

/**
 * AWS Signature Version 4, enough of it to call Amazon Polly.
 *
 * Written out rather than pulled from the AWS SDK because the SDK is a large dependency for one
 * signed POST, and this skill deliberately installs nothing: every other provider here needs only
 * an API key in a header. If a second AWS service ever appears, this is the piece to reuse.
 */

import crypto from 'node:crypto';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/**
 * Each path segment is encoded, but the separators are not — and AWS wants the stricter RFC 3986
 * set than encodeURIComponent produces, so the four characters it leaves alone are finished off.
 */
const encodeSegment = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function canonicalPath(pathname) {
  return pathname.split('/').map(encodeSegment).join('/') || '/';
}

function canonicalQuery(searchParams) {
  return [...searchParams.entries()]
    .map(([k, v]) => [encodeSegment(k), encodeSegment(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/**
 * Returns the headers to send, including Authorization. The body must be the exact bytes that
 * will go on the wire — signing one payload and sending another fails with a signature mismatch
 * that reads like a credentials problem.
 */
export function signRequest({
  method, url, region, service, accessKeyId, secretAccessKey, sessionToken,
  headers = {}, body = '', now = new Date(),
}) {
  const u = new URL(url);
  const amzDate = `${now.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 15)}Z`;
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256(body);

  const all = {
    ...headers,
    host: u.host,
    'x-amz-date': amzDate,
    ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
  };

  // Signed headers are lowercase, sorted, and their values trimmed — the server rebuilds this
  // string from what it receives, so any difference breaks the signature rather than the request.
  const canonicalHeaderNames = Object.keys(all).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalHeaders = canonicalHeaderNames.map((h) => `${h}:${lower[h]}\n`).join('');
  const signedHeaders = canonicalHeaderNames.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath(u.pathname),
    canonicalQuery(u.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');

  const signingKey = ['aws4_request'].reduce(
    (key, part) => hmac(key, part),
    hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service)
  );
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return {
    ...all,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
