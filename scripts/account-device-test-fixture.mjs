import assert from 'node:assert/strict';
import { constants, createCipheriv, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';

export const observeUrl = '/api/account-device/observe';
export const publicKeyUrl = '/api/account-device/public-key';
export const deviceContentType = 'application/octet-stream';

const prefix = Buffer.from('RDEV\x01', 'ascii');
export const wrappedKeyOffset = prefix.length + 2;
export const ivOffset = wrappedKeyOffset + 384;
export const ciphertextOffset = ivOffset + 12;

export function importDevicePublicKey(publicKey) {
  return createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' });
}

export function encryptDeviceBytes(publicKey, plaintext, wrappedSecret) {
  const aesKey = randomBytes(32);
  const iv = randomBytes(12);
  const wrappedKey = publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    wrappedSecret ?? aesKey,
  );
  const header = Buffer.alloc(wrappedKeyOffset);
  prefix.copy(header);
  header.writeUInt16BE(wrappedKey.length, prefix.length);
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv, { authTagLength: 16 });
  cipher.setAAD(prefix);
  return Buffer.concat([
    header,
    wrappedKey,
    iv,
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

export function encryptDeviceObservation(publicKey, observation) {
  return encryptDeviceBytes(publicKey, Buffer.from(JSON.stringify(observation)));
}

export function readBrowserDeviceEnvelope(request, userAgent) {
  assert.equal(request.method(), 'POST');
  assert.equal(request.headers()['content-type'], deviceContentType);
  const url = new URL(request.url());
  assert.equal(url.pathname, observeUrl);
  assert.equal(url.search, '');
  const body = request.postDataBuffer();
  assert.ok(Buffer.isBuffer(body));
  assert.ok(body.length > ciphertextOffset + 16);
  assert.deepEqual(body.subarray(0, prefix.length), prefix);
  assert.equal(body.readUInt16BE(prefix.length), 384);
  const cleartext = /tokenDigest|deviceInfo|environmentHash|renderHash|\{"(?:scope|userAgent)"/i;
  assert.doesNotMatch(body.toString('latin1'), cleartext);
  assert.doesNotMatch(JSON.stringify(request.headers()), cleartext);
  assert.equal(body.includes(userAgent), false);
  return body;
}
