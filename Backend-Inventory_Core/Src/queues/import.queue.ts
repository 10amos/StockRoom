import { Queue } from 'bullmq';
import { getBullMqRedisOptions } from '../config/bullmq';

export const IMPORT_QUEUE_NAME = 'stockroom-legacy-imports';

export interface ImportJobData {
  batchId: string;
}

export interface ImportJobResult {
  totalRows: number;
  loadedCount: number;
  correctedCount: number;
  skippedCount: number;
}

export const importQueue = new Queue<
  ImportJobData,
  ImportJobResult,
  'process-file'
>(IMPORT_QUEUE_NAME, {
  connection: getBullMqRedisOptions(),
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

export function getImportJobId(companyId: string, fileSha256: string): string {
  return `import-${companyId}-${fileSha256}`;
}

export async function enqueueImport(
  batchId: string,
  companyId: string,
  fileSha256: string,
): Promise<void> {
  await importQueue.add(
    'process-file',
    { batchId },
    { jobId: getImportJobId(companyId, fileSha256) },
  );
}
