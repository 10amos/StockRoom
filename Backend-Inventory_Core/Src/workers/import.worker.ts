import { UnrecoverableError, Worker } from 'bullmq';
import { getBullMqRedisOptions } from '../config/bullmq';
import { pgPool, redis } from '../config/db';
import {
  IMPORT_QUEUE_NAME,
  type ImportJobData,
  type ImportJobResult,
} from '../queues/import.queue';
import {
  InvalidImportFileError,
  processImportBatch,
} from '../services/import-processor.service';

export const importWorker = new Worker<
  ImportJobData,
  ImportJobResult,
  'process-file'
>(
  IMPORT_QUEUE_NAME,
  async (job) => {
    try {
      return await processImportBatch(job.data.batchId);
    } catch (error) {
      if (error instanceof InvalidImportFileError) {
        throw new UnrecoverableError(error.message);
      }
      throw error;
    }
  },
  {
    connection: getBullMqRedisOptions(),
    concurrency: Math.max(1, Number(process.env.IMPORT_WORKER_CONCURRENCY) || 1),
  },
);

importWorker.on('completed', (job, result) => {
  console.log(
    `[Import worker] Batch ${job.data.batchId} completed with ${result.totalRows} row(s)`,
  );
});

importWorker.on('failed', (job, error) => {
  if (!job) return;
  console.error(`[Import worker] Batch ${job.data.batchId} failed`, error);
  const attempts = job.opts.attempts ?? 1;
  if (job.attemptsMade < attempts && !(error instanceof UnrecoverableError)) return;

  const message = error.message.slice(0, 2000);
  void pgPool
    .query(
      `UPDATE import_batches
       SET status = 'FAILED', error_message = $1,
           completed_at = NOW()
       WHERE id = $2 AND status <> 'COMPLETED'`,
      [message, job.data.batchId],
    )
    .catch((updateError: unknown) => {
      console.error(
        `[Import worker] Failed to record failure for batch ${job.data.batchId}`,
        updateError,
      );
    });
});

importWorker.on('error', (error) => {
  console.error('[Import worker] Worker error', error);
});

if (require.main === module) {
  void importWorker
    .waitUntilReady()
    .then(() => console.log(`[Import worker] Listening on ${IMPORT_QUEUE_NAME}`))
    .catch((error: unknown) => {
      console.error('[Import worker] Failed to start', error);
      process.exitCode = 1;
    });

  const shutdown = async () => {
    await importWorker.close();
    redis.disconnect();
    await pgPool.end();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}
