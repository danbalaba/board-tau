import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

// 1. Database Message Encryption Key (Server-Only)
function getEncryptionKey(): Buffer {
  const hex = process.env.MESSAGE_ENCRYPTION_KEY;
  if (hex && hex.length === 64 && /^[0-9a-fA-F]{64}$/.test(hex)) {
    return Buffer.from(hex, 'hex');
  }
  const secret = hex || process.env.NEXTAUTH_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL SECURITY ERROR: MESSAGE_ENCRYPTION_KEY or NEXTAUTH_SECRET must be configured in production.');
    }
    return crypto.createHash('sha256').update('boardtau-dev-message-secret').digest();
  }
  return crypto.createHash('sha256').update(secret).digest();
}

// 2. URL Chat / Entity Token Encryption Key
function getChatTokenKey(): Buffer {
  const secret =
    process.env.CHAT_TOKEN_SECRET ||
    process.env.MESSAGE_ENCRYPTION_KEY ||
    process.env.NEXTAUTH_SECRET ||
    (process.env.NODE_ENV !== 'production' ? process.env.NEXT_PUBLIC_CHAT_TOKEN_SECRET || 'boardtau-dev-chat-token-secret' : undefined);

  if (!secret) {
    throw new Error('CRITICAL SECURITY ERROR: CHAT_TOKEN_SECRET, MESSAGE_ENCRYPTION_KEY, or NEXTAUTH_SECRET must be configured in production.');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptMessage(text: string): string {
  if (!text) return text;

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getEncryptionKey(), iv);

  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');

  const tag = cipher.getAuthTag();

  // Format: iv:tag:encryptedText
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
}

export function decryptMessage(encryptedText: string): string {
  // If it doesn't have the exact format iv:tag:encryptedText, it's a legacy plaintext message
  if (!encryptedText || !encryptedText.includes(':')) {
    return encryptedText;
  }

  const parts = encryptedText.split(':');
  if (parts.length !== 3) return encryptedText;

  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = parts[2];

    const candidates: Buffer[] = [getEncryptionKey()];

    if (process.env.MESSAGE_ENCRYPTION_KEY) {
      candidates.push(crypto.createHash('sha256').update(process.env.MESSAGE_ENCRYPTION_KEY).digest());
    }
    if (process.env.NEXTAUTH_SECRET) {
      candidates.push(crypto.createHash('sha256').update(process.env.NEXTAUTH_SECRET).digest());
    }

    // Add any configured previous rotated keys from .env
    const prevKeysRaw = process.env.PREVIOUS_MESSAGE_ENCRYPTION_KEYS;
    if (prevKeysRaw) {
      prevKeysRaw.split(',').forEach((k) => {
        const trimmed = k.trim();
        if (trimmed) {
          if (trimmed.length === 64 && /^[0-9a-fA-F]{64}$/.test(trimmed)) {
            candidates.push(Buffer.from(trimmed, 'hex'));
          }
          candidates.push(crypto.createHash('sha256').update(trimmed).digest());
        }
      });
    }

    // Only include legacy dev fallback keys outside production
    if (process.env.NODE_ENV !== 'production') {
      candidates.push(
        crypto.createHash('sha256').update('boardtau-db-message-secret').digest(),
        crypto.createHash('sha256').update('development-fallback-secret-do-not-use-in-prod').digest(),
        crypto.scryptSync('development-fallback-secret-do-not-use-in-prod', 'salt', 32)
      );
    }

    for (const key of candidates) {
      try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);

        let decrypted = decipher.update(encrypted, 'hex', 'utf8');
        decrypted += decipher.final('utf8');

        return decrypted;
      } catch {
        // Try next key candidate silently
      }
    }

    return '🔒 This message was encrypted with a previous key.';
  } catch {
    return '🔒 This message could not be decrypted.';
  }
}

export function encryptChatToken(listingId: string, otherUserId: string): string {
  if (!listingId || !otherUserId) return '';
  try {
    const payload = JSON.stringify({ listingId, otherUserId });
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, getChatTokenKey(), iv);

    let encrypted = cipher.update(payload, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const tag = cipher.getAuthTag();

    const raw = `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
    const base64 = Buffer.from(raw, 'utf8').toString('base64');
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (error) {
    console.error('Failed to encrypt chat token:', error);
    return '';
  }
}

export function decryptChatToken(token: string): { listingId: string; otherUserId: string } | null {
  if (!token) return null;
  try {
    let base64 = token.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    const raw = Buffer.from(base64, 'base64').toString('utf8');
    const parts = raw.split(':');
    if (parts.length !== 3) return null;

    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = parts[2];

    const decipher = crypto.createDecipheriv(ALGORITHM, getChatTokenKey(), iv);
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return JSON.parse(decrypted);
  } catch (error) {
    console.error('Failed to decrypt chat token:', error);
    return null;
  }
}

function getEntityTokenKeyCandidates(): Buffer[] {
  const candidates: Buffer[] = [getChatTokenKey()];

  if (process.env.MESSAGE_ENCRYPTION_KEY) {
    if (process.env.MESSAGE_ENCRYPTION_KEY.length === 64 && /^[0-9a-fA-F]{64}$/.test(process.env.MESSAGE_ENCRYPTION_KEY)) {
      candidates.push(Buffer.from(process.env.MESSAGE_ENCRYPTION_KEY, 'hex'));
    }
    candidates.push(crypto.createHash('sha256').update(process.env.MESSAGE_ENCRYPTION_KEY).digest());
  }
  if (process.env.NEXTAUTH_SECRET) {
    candidates.push(crypto.createHash('sha256').update(process.env.NEXTAUTH_SECRET).digest());
  }
  if (process.env.NODE_ENV !== 'production') {
    if (process.env.NEXT_PUBLIC_CHAT_TOKEN_SECRET) {
      candidates.push(crypto.createHash('sha256').update(process.env.NEXT_PUBLIC_CHAT_TOKEN_SECRET).digest());
    }
    candidates.push(
      crypto.createHash('sha256').update('boardtau-chat-url-token-secret').digest(),
      crypto.createHash('sha256').update('development-fallback-secret-do-not-use-in-prod').digest()
    );
  }

  return candidates;
}

export function encryptEntityId(id: string): string {
  if (!id) return '';
  try {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, getChatTokenKey(), iv);

    let encrypted = cipher.update(id, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const tag = cipher.getAuthTag();

    const raw = `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
    const base64 = Buffer.from(raw, 'utf8').toString('base64');
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (error) {
    console.error('Failed to encrypt entity ID:', error);
    throw error;
  }
}

/**
 * Strict entity token decryption that rejects raw unencrypted ObjectIds or malformed strings.
 * Used by public QR verification routes (/verify/[id] and /verify/slip/[id]).
 */
export function decryptEntityIdStrict(token: string): { id: string | null; isTampered: boolean } {
  if (!token) return { id: null, isTampered: true };
  // Reject raw MongoDB ObjectIds on public verification endpoints to prevent ID enumeration
  if (/^[0-9a-fA-F]{24}$/.test(token)) {
    return { id: null, isTampered: true };
  }
  try {
    let base64 = token.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    const raw = Buffer.from(base64, 'base64').toString('utf8');
    const parts = raw.split(':');
    if (parts.length !== 3) {
      return { id: null, isTampered: true };
    }

    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = parts[2];

    const candidates = getEntityTokenKeyCandidates();

    for (const key of candidates) {
      try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);

        let decrypted = decipher.update(encrypted, 'hex', 'utf8');
        decrypted += decipher.final('utf8');

        if (decrypted) {
          return { id: decrypted, isTampered: false };
        }
      } catch {
        // Try next candidate silently
      }
    }

    return { id: null, isTampered: true };
  } catch {
    return { id: null, isTampered: true };
  }
}

export function decryptEntityIdWithIntegrity(token: string): { id: string | null; isTampered: boolean } {
  if (!token) return { id: null, isTampered: false };
  // Fallback: If it's already a 24-character hex MongoDB ObjectId (internal dashboard query params), return it directly
  if (/^[0-9a-fA-F]{24}$/.test(token)) {
    return { id: token, isTampered: false };
  }
  return decryptEntityIdStrict(token);
}

export function decryptEntityId(token: string): string {
  const result = decryptEntityIdWithIntegrity(token);
  return result.id || token;
}

export function decryptReportToken(token: string): { reportId: string | null; isTampered: boolean } {
  if (!token) return { reportId: null, isTampered: false };
  if (/^BTAU-[A-Z0-9-]+$/.test(token)) {
    return { reportId: token, isTampered: false };
  }
  if (/^[0-9a-fA-F]{24}$/.test(token)) {
    return { reportId: null, isTampered: true };
  }
  const strictResult = decryptEntityIdStrict(token);
  return { reportId: strictResult.id, isTampered: strictResult.isTampered };
}
