import express, { Router } from 'express';
import { getEnv } from '../../config/env.js';
import { BadRequestError, ValidationError } from '../../utils/errors.js';
import { paymentWebhookSchema } from './payments.schemas.js';
import { PaymentsService } from './payments.service.js';
import { verifyWebhookSignature } from './payments.signature.js';

export function createPaymentsRouter(service: PaymentsService = new PaymentsService()): Router {
  const router = Router();

  // Mount raw body parser solely on /webhook BEFORE global express.json()
  // so HMAC-SHA256 is verified against the exact bytes transmitted.
  router.post(
    '/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    async (req, res, next) => {
      try {
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
        const signatureHeader = req.headers['x-signature'];
        const env = getEnv();

        verifyWebhookSignature(
          rawBody,
          typeof signatureHeader === 'string' ? signatureHeader : undefined,
          env.PAYMENT_WEBHOOK_SECRET,
          env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
        );

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new BadRequestError('Malformed JSON in webhook request body');
        }

        const validated = paymentWebhookSchema.safeParse(parsedJson);
        if (!validated.success) {
          throw new ValidationError(
            'Request validation failed',
            validated.error.issues.map((issue) => ({
              field: issue.path.join('.') || 'root',
              message: issue.message,
            })),
          );
        }

        const result = await service.processWebhook(
          validated.data,
          parsedJson as Record<string, unknown>,
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
