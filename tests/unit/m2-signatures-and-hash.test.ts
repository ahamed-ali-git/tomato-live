import { describe, expect, it } from 'vitest';
import {
  computeWebhookSignature,
  parseSignatureHeader,
  verifyWebhookSignature,
} from '../../src/modules/payments/payments.signature.js';
import { computeRequestHash } from '../../src/utils/hash.js';

describe('Milestone 2 utilities: canonical hash & HMAC webhook signatures', () => {
  const secret = 'test-webhook-signing-secret';
  const rawBody = Buffer.from(
    JSON.stringify({
      id: 'evt_123',
      type: 'payment.succeeded',
      data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 299.5 },
    }),
    'utf8',
  );

  it('produces identical SHA-256 hash regardless of object key order', () => {
    const a = { restaurant_id: 'r1', total: 100, items: [{ name: 'Dosa', quantity: 2 }] };
    const b = { items: [{ quantity: 2, name: 'Dosa' }], total: 100, restaurant_id: 'r1' };
    expect(computeRequestHash(a)).toBe(computeRequestHash(b));
  });

  it('produces different SHA-256 hash when payload differs', () => {
    const a = { restaurant_id: 'r1', total: 100 };
    const b = { restaurant_id: 'r1', total: 101 };
    expect(computeRequestHash(a)).not.toBe(computeRequestHash(b));
  });

  it('verifies a valid HMAC-SHA256 webhook signature within tolerance window', () => {
    const now = 1_700_000_000;
    const sig = computeWebhookSignature(secret, now, rawBody);
    const header = `t=${now},v1=${sig}`;

    expect(parseSignatureHeader(header)).toEqual({ timestamp: now, signature: sig });
    expect(() => verifyWebhookSignature(rawBody, header, secret, 300, now + 60)).not.toThrow();
  });

  it('rejects missing, malformed, forged, expired, future-skewed, and tampered signatures', () => {
    const now = 1_700_000_000;
    const validSig = computeWebhookSignature(secret, now, rawBody);
    const validHeader = `t=${now},v1=${validSig}`;

    expect(() => verifyWebhookSignature(rawBody, undefined, secret, 300, now)).toThrow(/Missing/i);
    expect(() => verifyWebhookSignature(rawBody, 'bad-header', secret, 300, now)).toThrow(/Malformed/i);
    expect(() =>
      verifyWebhookSignature(rawBody, `t=${now},v1=${'0'.repeat(64)}`, secret, 300, now),
    ).toThrow(/Invalid webhook signature/i);
    expect(() => verifyWebhookSignature(rawBody, validHeader, secret, 300, now + 301)).toThrow(
      /replay window/i,
    );
    expect(() => verifyWebhookSignature(rawBody, validHeader, secret, 300, now - 301)).toThrow(
      /replay window/i,
    );

    const tamperedBody = Buffer.from(rawBody.toString('utf8').replace('299.5', '1.0'), 'utf8');
    expect(() => verifyWebhookSignature(tamperedBody, validHeader, secret, 300, now)).toThrow(
      /Invalid webhook signature/i,
    );
  });
});
