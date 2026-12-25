import crypto from 'node:crypto';
import { UnauthorizedError } from '../../utils/errors.js';

export interface ParsedWebhookSignature {
  timestamp: number;
  signature: string;
}

export function parseSignatureHeader(header: string): ParsedWebhookSignature {
  const parts = header.split(',').map((part) => part.trim());
  let timestampStr: string | undefined;
  let signature: string | undefined;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') signature = val;
  }

  if (!timestampStr || !signature || !/^\d+$/.test(timestampStr) || !/^[a-fA-F0-9]{64}$/.test(signature)) {
    throw new UnauthorizedError('Malformed X-Signature header');
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new UnauthorizedError('Invalid webhook signature timestamp');
  }

  return { timestamp, signature: signature.toLowerCase() };
}

export function computeWebhookSignature(
  secret: string,
  timestamp: number | string,
  rawBody: string | Buffer,
): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestamp}.`, 'utf8');
  hmac.update(rawBody);
  return hmac.digest('hex');
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  toleranceSeconds: number,
  nowUnix: number = Math.floor(Date.now() / 1000),
): ParsedWebhookSignature {
  if (!header || header.trim().length === 0) {
    throw new UnauthorizedError('Missing X-Signature header');
  }

  const parsed = parseSignatureHeader(header);

  if (Math.abs(nowUnix - parsed.timestamp) > toleranceSeconds) {
    throw new UnauthorizedError('Webhook signature timestamp outside allowed replay window');
  }

  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signature, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new UnauthorizedError('Invalid webhook signature');
  }

  return parsed;
}
