import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { getEnv } from '../../config/env.js';
import { createBullRedisConnection } from '../../db/redis.js';
import { logger } from '../../utils/logger.js';
import { publishOfflineEventsForStaleRiders } from '../tracking/tracking.service.js';
import { DispatchService } from './dispatch.service.js';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export type DispatchJobData =
  | { kind: 'dispatch-order'; orderId: string; dispatchAttempt: number }
  | { kind: 'expire-offer'; offerId: string; orderId: string };

export interface DispatchRuntimeOptions {
  queueName?: string;
  offerTimeoutSeconds?: number;
  radiusKm?: number;
  offlineSeconds?: number;
  retryDelayMs?: number;
  outboxPollIntervalMs?: number;
  workerConcurrency?: number;
}

export class DispatchRuntime {
  private queue: Queue<DispatchJobData> | null = null;
  private worker: Worker<DispatchJobData> | null = null;
  private queueConn: Redis | null = null;
  private workerConn: Redis | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private readonly queueName: string;
  private readonly service: DispatchService;
  private readonly opts: DispatchRuntimeOptions;

  constructor(service: DispatchService = new DispatchService(), opts: DispatchRuntimeOptions = {}) {
    this.service = service;
    this.opts = opts;
    this.queueName = opts.queueName ?? DISPATCH_QUEUE_NAME;
  }

  async start(): Promise<void> {
    if (this.worker) return;
    const env = getEnv();
    const retryDelayMs = this.opts.retryDelayMs ?? env.DISPATCH_RETRY_DELAY_MS;
    const pollIntervalMs = this.opts.outboxPollIntervalMs ?? env.OUTBOX_POLL_INTERVAL_MS;
    const concurrency = this.opts.workerConcurrency ?? env.DISPATCH_WORKER_CONCURRENCY;

    this.queueConn = createBullRedisConnection();
    this.workerConn = createBullRedisConnection();

    this.queue = new Queue<DispatchJobData>(this.queueName, {
      connection: this.queueConn,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: retryDelayMs },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });

    this.worker = new Worker<DispatchJobData>(
      this.queueName,
      async (job: Job<DispatchJobData>) => this.processJob(job),
      {
        connection: this.workerConn,
        concurrency,
      },
    );

    this.worker.on('failed', (job, err) => {
      logger.error({ jobId: job?.id, kind: job?.data?.kind, err }, 'Dispatch job failed');
    });

    // Immediate recovery pass on startup (handles worker crashes & restarts)
    await this.runMaintenanceTick();

    this.pollTimer = setInterval(() => {
      void this.runMaintenanceTick();
    }, pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async enqueueDispatchOrder(
    orderId: string,
    dispatchAttempt: number = 1,
    opts: { jobId?: string; delayMs?: number } = {},
  ): Promise<void> {
    if (!this.queue) {
      throw new Error('DispatchRuntime queue is not started');
    }
    const jobId = opts.jobId ?? `dispatch-${orderId}-a${dispatchAttempt}`;
    await this.queue.add(
      'dispatch-order',
      { kind: 'dispatch-order', orderId, dispatchAttempt },
      {
        jobId,
        ...(opts.delayMs && opts.delayMs > 0 ? { delay: opts.delayMs } : {}),
      },
    );
  }

  async enqueueExpireOffer(offerId: string, orderId: string, delayMs: number): Promise<void> {
    if (!this.queue) {
      throw new Error('DispatchRuntime queue is not started');
    }
    await this.queue.add(
      'expire-offer',
      { kind: 'expire-offer', offerId, orderId },
      {
        jobId: `expire-${offerId}`,
        delay: Math.max(0, delayMs),
      },
    );
  }

  async processJob(job: Job<DispatchJobData>): Promise<void> {
    const env = getEnv();
    const offerTimeoutSeconds = this.opts.offerTimeoutSeconds ?? env.OFFER_TIMEOUT_SECONDS;
    const retryDelayMs = this.opts.retryDelayMs ?? env.DISPATCH_RETRY_DELAY_MS;

    if (job.data.kind === 'dispatch-order') {
      const outcome = await this.service.attemptDispatchOrder(
        job.data.orderId,
        job.data.dispatchAttempt,
        {
          offerTimeoutSeconds,
          radiusKm: this.opts.radiusKm ?? env.DISPATCH_RADIUS_KM,
          offlineSeconds: this.opts.offlineSeconds ?? env.RIDER_OFFLINE_SECONDS,
        },
      );

      if (outcome.action === 'offered') {
        await this.enqueueExpireOffer(
          outcome.offerId,
          outcome.orderId,
          offerTimeoutSeconds * 1000,
        );
      } else if (outcome.action === 'no_rider') {
        // Re-schedule with backoff (new attempt allows retrying all riders after cooldown)
        await this.enqueueDispatchOrder(
          outcome.orderId,
          outcome.dispatchAttempt + 1,
          {
            jobId: `dispatch-retry-${outcome.orderId}-a${outcome.dispatchAttempt + 1}-${Date.now()}`,
            delayMs: retryDelayMs,
          },
        );
      }
      return;
    }

    if (job.data.kind === 'expire-offer') {
      const outcome = await this.service.expireOffer(job.data.offerId);
      if (outcome.action === 'expired') {
        await this.enqueueDispatchOrder(
          outcome.orderId,
          outcome.dispatchAttempt,
          {
            jobId: `dispatch-after-exp-${outcome.orderId}-${outcome.offerId}`,
          },
        );
      }
    }
  }

  async runMaintenanceTick(): Promise<void> {
    if (this.polling || !this.queue) return;
    this.polling = true;
    const env = getEnv();
    const retryDelayMs = this.opts.retryDelayMs ?? env.DISPATCH_RETRY_DELAY_MS;

    try {
      await this.service.recoverStuckProcessingOutbox();

      const overdueIds = await this.service.findOverduePendingOfferIds();
      for (const offerId of overdueIds) {
        const exp = await this.service.expireOffer(offerId);
        if (exp.action === 'expired') {
          await this.enqueueDispatchOrder(exp.orderId, exp.dispatchAttempt, {
            jobId: `dispatch-recover-exp-${exp.orderId}-${offerId}`,
          });
        }
      }

      // Notify SSE tracking subscribers when an assigned rider goes offline (>60s silent)
      await publishOfflineEventsForStaleRiders();

      // Bounded recovery for non-persistent Redis restarts / lost queued dispatch jobs
      const orphanedOrderIds = await this.service.findOrphanedReadyOrderIds(25);
      for (const orderId of orphanedOrderIds) {
        await this.enqueueDispatchOrder(orderId, 1, {
          jobId: `recover-orphan-${orderId}`,
        });
      }

      const batch = await this.service.claimPendingOutboxBatch(25);
      for (const item of batch) {
        try {
          if (item.event_type === 'order.ready') {
            await this.enqueueDispatchOrder(item.order_id, 1, {
              jobId: `outbox-${item.id}`,
            });
          }
          await this.service.markOutboxDispatched(item.id);
        } catch (err) {
          logger.error({ outboxId: item.id, err }, 'Failed to publish outbox event');
          await this.service.markOutboxRetry(item.id, retryDelayMs);
        }
      }
    } catch (err) {
      logger.error({ err }, 'Dispatch maintenance tick failed');
    } finally {
      this.polling = false;
    }
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
    if (this.workerConn) {
      this.workerConn.disconnect();
      this.workerConn = null;
    }
    if (this.queueConn) {
      this.queueConn.disconnect();
      this.queueConn = null;
    }
  }
}
