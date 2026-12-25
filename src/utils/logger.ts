import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  base: { service: 'tomato-live' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'password',
      'passwordHash',
      'token',
      'apiKey',
      'GEMINI_API_KEY',
      'JWT_SECRET',
      'PAYMENT_WEBHOOK_SECRET',
    ],
    censor: '[REDACTED]',
  },
});
