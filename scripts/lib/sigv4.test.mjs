import assert from 'node:assert/strict';
import { signRequest } from './sigv4.mjs';

/**
 * AWS publishes a worked example of Signature Version 4 with a fixed date and credentials. A
 * signer either reproduces it exactly or is wrong, and "wrong" surfaces at runtime as a 403 that
 * reads like a bad key — so this is the test that saves the afternoon.
 */
const signed = signRequest({
  method: 'GET',
  url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
  region: 'us-east-1',
  service: 'iam',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
  body: '',
  now: new Date(Date.UTC(2015, 7, 30, 12, 36, 0)),
});

assert.equal(
  signed.Authorization,
  'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, '
  + 'SignedHeaders=content-type;host;x-amz-date, '
  + 'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7'
);
assert.equal(signed['x-amz-date'], '20150830T123600Z');

// A session token must be signed, not merely sent: temporary credentials are rejected when the
// token is outside the signature.
const temp = signRequest({
  method: 'POST',
  url: 'https://polly.us-east-1.amazonaws.com/v1/speech',
  region: 'us-east-1',
  service: 'polly',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
  sessionToken: 'token',
  body: '{}',
  now: new Date(Date.UTC(2015, 7, 30, 12, 36, 0)),
});
assert.match(temp.Authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token/);

console.log('sigv4: ok');
