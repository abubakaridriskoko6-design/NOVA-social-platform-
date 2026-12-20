import { createHash } from 'node:crypto';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import env from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { createB2S3Client } from '../lib/mediaStorage.js';

export interface NeonMediaRow {
  key: string;
  bytes: Uint8Array;
  contentType: string;
  ownerUserId: string | null;
}

export interface MediaB2MigrationDependencies {
  listBatch(cursor: string | undefined, batchSize: number): Promise<NeonMediaRow[]>;
  put(row: NeonMediaRow): Promise<void>;
  verify(row: NeonMediaRow): Promise<void>;
}

export interface MediaB2MigrationResult {
  scanned: number;
  uploaded: number;
  verified: number;
  mismatched: number;
}

export const DEFAULT_MIGRATION_BATCH_SIZE = 1;
const MAX_MIGRATION_BATCH_SIZE = 100;
const MAX_RETRY_ATTEMPTS = 4;
const INITIAL_RETRY_DELAY_MS = 100;
const MAX_RETRY_DELAY_MS = 1_000;

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export class MediaVerificationMismatchError extends Error {
  constructor(key: string, mismatches: string[]) {
    super(`B2 verification mismatch for ${key}: ${mismatches.join(', ')}`);
    this.name = 'MediaVerificationMismatchError';
  }
}

export function isRetryableB2Error(error: unknown) {
  if (!(error instanceof Error)) return false;
  const detail = error as Error & {
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
    $retryable?: unknown;
  };
  const statusCode = detail.$metadata?.httpStatusCode;
  const code = typeof detail.code === 'string' ? detail.code : error.name;

  if (/^(AccessDenied|AccessDeniedException|CredentialsError|CredentialsProviderError|ExpiredToken|InvalidAccessKeyId|InvalidConfiguration|InvalidSignatureException|InvalidToken|SignatureDoesNotMatch|UnrecognizedClientException|ConfigError|ERR_INVALID_URL)$/.test(code)) {
    return false;
  }
  if ([
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'EPIPE',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENETUNREACH',
    'RequestTimeout',
    'RequestTimeoutException',
    'SlowDown',
    'Throttling',
    'ThrottlingException',
    'TooManyRequestsException',
    'InternalError',
    'ServiceUnavailable',
  ].includes(code)) return true;

  if (typeof statusCode === 'number') {
    if ([401, 403].includes(statusCode) || (statusCode >= 400 && statusCode < 500 && ![408, 429].includes(statusCode))) {
      return false;
    }
    if (statusCode === 408 || statusCode === 429 || statusCode >= 500) return true;
  }

  if (error.name === 'TimeoutError' || error.name === 'NetworkingError') return true;

  return Boolean(detail.$retryable);
}

async function retry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === MAX_RETRY_ATTEMPTS || !isRetryableB2Error(error)) throw error;
      const delay = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

export async function migrateNeonMediaToB2(
  dependencies: MediaB2MigrationDependencies,
  batchSize = DEFAULT_MIGRATION_BATCH_SIZE,
): Promise<MediaB2MigrationResult> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_MIGRATION_BATCH_SIZE) {
    throw new RangeError(`Migration batch size must be an integer between 1 and ${MAX_MIGRATION_BATCH_SIZE}.`);
  }

  const result: MediaB2MigrationResult = { scanned: 0, uploaded: 0, verified: 0, mismatched: 0 };
  let cursor: string | undefined;

  while (true) {
    const rows = await retry(() => dependencies.listBatch(cursor, batchSize));
    if (!rows.length) break;

    for (const row of rows) {
      result.scanned += 1;
      try {
        await retry(() => dependencies.verify(row));
      } catch (error) {
        if (!isObjectNotFound(error) && !(error instanceof MediaVerificationMismatchError)) throw error;
        await retry(() => dependencies.put(row));
        await retry(() => dependencies.verify(row));
        result.uploaded += 1;
        result.mismatched += 1;
      }
      result.verified += 1;
    }

    cursor = rows[rows.length - 1]?.key;
  }

  return result;
}

export function isObjectNotFound(error: unknown) {
  if (!(error instanceof Error)) return false;
  const metadata = '$metadata' in error ? error.$metadata : undefined;
  const statusCode = metadata && typeof metadata === 'object' && 'httpStatusCode' in metadata
    ? metadata.httpStatusCode
    : undefined;
  return statusCode === 404 || error.name === 'NoSuchKey' || error.name === 'NotFound';
}

export async function verifyB2Object(client: S3Client, bucket: string, row: NeonMediaRow) {
  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: row.key }));
  const mismatches: string[] = [];
  if (head.ContentLength !== row.bytes.length) mismatches.push('size');
  if (head.ContentType !== row.contentType) mismatches.push('ContentType');
  if ((head.Metadata?.['owner-user-id'] ?? null) !== row.ownerUserId) mismatches.push('owner-user-id metadata');

  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: row.key }));
  if (!response.Body) {
    mismatches.push('SHA-256/body');
  } else {
    const bytes = await response.Body.transformToByteArray();
    if (bytes.length !== row.bytes.length || sha256(bytes) !== sha256(row.bytes)) {
      mismatches.push('SHA-256');
    }
  }

  if (mismatches.length) throw new MediaVerificationMismatchError(row.key, mismatches);
}

function migrationBatchSize(value: string | undefined) {
  if (value === undefined || value === '') return DEFAULT_MIGRATION_BATCH_SIZE;
  const batchSize = Number(value);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_MIGRATION_BATCH_SIZE) {
    throw new RangeError(`MEDIA_MIGRATION_BATCH_SIZE must be an integer between 1 and ${MAX_MIGRATION_BATCH_SIZE}.`);
  }
  return batchSize;
}

async function defaultDependencies(client: S3Client, bucket: string): Promise<MediaB2MigrationDependencies> {
  return {
    listBatch: async (cursor, batchSize) => prisma.registrationMediaObject.findMany({
      take: batchSize,
      ...(cursor ? { cursor: { key: cursor }, skip: 1 } : {}),
      orderBy: { key: 'asc' },
      select: { key: true, bytes: true, contentType: true, ownerUserId: true },
    }),
    put: async (row) => {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: row.key,
        Body: Buffer.from(row.bytes),
        ContentType: row.contentType,
        Metadata: row.ownerUserId ? { 'owner-user-id': row.ownerUserId } : {},
      }));
    },
    verify: (row) => verifyB2Object(client, bucket, row),
  };
}

async function run() {
  if (!env.MEDIA_STORAGE_B2_BUCKET || !env.MEDIA_STORAGE_B2_ENDPOINT
    || !env.MEDIA_STORAGE_B2_KEY_ID || !env.MEDIA_STORAGE_B2_APPLICATION_KEY) {
    throw new Error('All four MEDIA_STORAGE_B2_* settings are required for migration.');
  }
  const client = createB2S3Client(
    env.MEDIA_STORAGE_B2_ENDPOINT,
    env.MEDIA_STORAGE_B2_KEY_ID,
    env.MEDIA_STORAGE_B2_APPLICATION_KEY,
  );
  const dependencies = await defaultDependencies(client, env.MEDIA_STORAGE_B2_BUCKET);
  const batchSize = migrationBatchSize(process.env.MEDIA_MIGRATION_BATCH_SIZE);
  const result = await migrateNeonMediaToB2(dependencies, batchSize);
  await prisma.$disconnect();
  console.log(JSON.stringify({ event: 'media_migration_completed', ...result }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void run().catch(async (error: unknown) => {
    await prisma.$disconnect().catch(() => undefined);
    console.error(JSON.stringify({
      event: 'media_migration_failed',
      message: error instanceof Error ? error.message : 'Media migration failed.',
    }));
    process.exitCode = 1;
  });
}
