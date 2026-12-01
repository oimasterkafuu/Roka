import {
  constants as cryptoConstants,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPair,
  KeyObject,
  privateDecrypt,
  randomUUID,
} from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const generateRsa = promisify(generateKeyPair);
const keyFile = 'account-device-private.pem';
const modulusLength = 3072;
const wrappedKeyLength = modulusLength / 8;
const prefix = Buffer.from('RDEV\x01', 'ascii');
const wrappedKeyOffset = prefix.length + 2;
const ivOffset = wrappedKeyOffset + wrappedKeyLength;
const ciphertextOffset = ivOffset + 12;
const tagLength = 16;
const aesKeyLength = 32;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function readPrivateKey(file: string): Promise<KeyObject> {
  const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error('Invalid account device private key file');
    if ((stats.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    const key = createPrivateKey(await handle.readFile());
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== modulusLength) {
      throw new Error('Invalid account device private key');
    }
    return key;
  } finally {
    await handle.close();
  }
}

async function loadPrivateKey(dataDir: string): Promise<KeyObject> {
  const file = path.join(dataDir, keyFile);
  try {
    return await readPrivateKey(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const { privateKey } = await generateRsa('rsa', { modulusLength });
  const temporaryFile = `${file}.${randomUUID()}.tmp`;
  const temporary = await open(temporaryFile, 'wx', 0o600);
  try {
    try {
      await temporary.chmod(0o600);
      await temporary.writeFile(privateKey.export({ type: 'pkcs8', format: 'pem' }));
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    try {
      await link(temporaryFile, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return await readPrivateKey(file);
    }
    const directory = await open(dataDir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return privateKey;
  } finally {
    await unlink(temporaryFile);
  }
}

function decryptObservation(body: unknown, privateKey: KeyObject): unknown {
  if (
    !Buffer.isBuffer(body) ||
    body.length <= ciphertextOffset + tagLength ||
    !body.subarray(0, prefix.length).equals(prefix) ||
    body.readUInt16BE(prefix.length) !== wrappedKeyLength
  ) {
    return null;
  }
  try {
    const aesKey = privateDecrypt(
      { key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      body.subarray(wrappedKeyOffset, ivOffset),
    );
    if (aesKey.length !== aesKeyLength) return null;

    const tagOffset = body.length - tagLength;
    const decipher = createDecipheriv('aes-256-gcm', aesKey, body.subarray(ivOffset, ciphertextOffset), {
      authTagLength: tagLength,
    });
    decipher.setAAD(prefix);
    decipher.setAuthTag(body.subarray(tagOffset));
    const plaintext = Buffer.concat([
      decipher.update(body.subarray(ciphertextOffset, tagOffset)),
      decipher.final(),
    ]);
    return JSON.parse(utf8.decode(plaintext)) as unknown;
  } catch {
    return null;
  }
}

export async function loadAccountDeviceCrypto(dataDir: string) {
  const privateKey = await loadPrivateKey(dataDir);
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  return { publicKey, decrypt: (body: unknown): unknown => decryptObservation(body, privateKey) };
}
