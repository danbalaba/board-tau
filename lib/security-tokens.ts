/**
 * Security Token Utility for Signing and Verifying Restriction URLs
 * Edge Runtime & Node.js Compatible (Pure TypeScript HMAC-SHA256, zero Node 'crypto' dependency).
 * Uses constant-time signature verification and server-only signing secrets.
 */

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export interface RestrictionTokenPayload {
  email: string;
  reason: 'suspended' | 'banned' | string;
  exp: number;
  nonce?: string;
}

// Standard FIPS 180-4 SHA-256 constants
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(message: Uint8Array): Uint8Array {
  const bitLen = message.length * 8;
  const paddedLen = Math.ceil((message.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(message);
  padded[message.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function hmacSha256(keyBytes: Uint8Array, dataBytes: Uint8Array): Uint8Array {
  const blockSize = 64;
  let key = keyBytes.length > blockSize ? sha256(keyBytes) : keyBytes;
  const paddedKey = new Uint8Array(blockSize);
  paddedKey.set(key);

  const oKeyPad = new Uint8Array(blockSize + 32);
  const iKeyPad = new Uint8Array(blockSize + dataBytes.length);
  for (let i = 0; i < blockSize; i++) {
    oKeyPad[i] = paddedKey[i] ^ 0x5c;
    iKeyPad[i] = paddedKey[i] ^ 0x36;
  }
  iKeyPad.set(dataBytes, blockSize);

  const innerHash = sha256(iKeyPad);
  oKeyPad.set(innerHash, blockSize);
  return sha256(oKeyPad);
}

function toBase64Url(bytes: Uint8Array): string {
  let binString = '';
  for (let i = 0; i < bytes.length; i++) {
    binString += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === 'function') {
    return btoa(binString).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  try {
    let base64 = input.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) base64 += '=';
    if (typeof atob === 'function') {
      const binString = atob(base64);
      const out = new Uint8Array(binString.length);
      for (let i = 0; i < binString.length; i++) {
        out[i] = binString.charCodeAt(i);
      }
      return out;
    }
    return new Uint8Array(Buffer.from(base64, 'base64'));
  } catch {
    return null;
  }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function getSecretKey(): string {
  const secret =
    process.env.RESTRICTION_TOKEN_SECRET ||
    process.env.CHAT_TOKEN_SECRET ||
    process.env.NEXTAUTH_SECRET;

  if (!secret) {
    if (process.env.NODE_ENV !== 'production') {
      return 'dev-only-restriction-signing-secret';
    }
    throw new Error(
      'CRITICAL SECURITY ERROR: RESTRICTION_TOKEN_SECRET, CHAT_TOKEN_SECRET, or NEXTAUTH_SECRET must be defined.'
    );
  }
  return secret;
}

export function isValidRestrictionEmail(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && EMAIL_REGEX.test(trimmed);
}

/**
 * Creates a cryptographically signed (HMAC-SHA256) restriction token.
 * Server/Edge only — never exposes the signing secret to clients.
 */
export function createRestrictionToken(email: string, reason: 'suspended' | 'banned' | string): string {
  const secretKey = getSecretKey();
  const encoder = new TextEncoder();

  let nonce = '';
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const rand = new Uint8Array(8);
    globalThis.crypto.getRandomValues(rand);
    nonce = toBase64Url(rand);
  } else {
    nonce = Math.random().toString(36).slice(2, 10);
  }

  const payload: RestrictionTokenPayload = {
    email: email.trim().toLowerCase(),
    reason,
    exp: Date.now() + TOKEN_TTL_MS,
    nonce,
  };

  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sigBytes = hmacSha256(encoder.encode(secretKey), encoder.encode(payloadB64));
  const sigB64 = toBase64Url(sigBytes);
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies the HMAC-SHA256 signature and expiration of a restriction token (Server / Edge Middleware).
 * Returns payload if valid & unexpired, otherwise null.
 */
export function verifyRestrictionToken(
  token?: string | null,
  expectedReason?: string
): RestrictionTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;

    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;

    const providedSig = fromBase64Url(sigB64);
    if (!providedSig || providedSig.length !== 32) return null;

    const secretKey = getSecretKey();
    const encoder = new TextEncoder();
    const expectedSig = hmacSha256(encoder.encode(secretKey), encoder.encode(payloadB64));

    if (!timingSafeEqualBytes(providedSig, expectedSig)) {
      return null;
    }

    const payloadBytes = fromBase64Url(payloadB64);
    if (!payloadBytes) return null;

    const payload: RestrictionTokenPayload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (!payload || typeof payload.email !== 'string' || !payload.email || typeof payload.exp !== 'number') {
      return null;
    }

    if (expectedReason && payload.reason !== expectedReason) {
      return null;
    }

    if (payload.exp < Date.now()) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

/**
 * Client-safe decoder for pages already protected by Edge middleware signature checks.
 * Does NOT access server secrets; only parses the non-secret display payload.
 */
export function decodeRestrictionTokenPayload(token?: string | null): RestrictionTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  try {
    const [payloadB64] = token.split('.');
    if (!payloadB64) return null;
    const payloadBytes = fromBase64Url(payloadB64);
    if (!payloadBytes) return null;
    const payload: RestrictionTokenPayload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (!payload || typeof payload.email !== 'string' || typeof payload.exp !== 'number') {
      return null;
    }
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
