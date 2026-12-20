import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { envSchema } from '../config/env.js';
import { app } from '../app.js';
import { fallbackStore } from '../lib/fallbackStore.js';
import { clearCommand2AStores } from '../lib/platform.js';
import { createB2S3Client, installMediaStorage, B2MediaStorage } from '../lib/mediaStorage.js';
import type { MediaStorage } from '../lib/mediaStorage.js';
import {
  MediaVerificationMismatchError,
  migrateNeonMediaToB2,
  verifyB2Object,
} from '../scripts/migrate-media-to-b2.js';
import { socialStore } from '../lib/socialStore.js';
import sharp from 'sharp';

const { mockS3Send, mockS3Config } = vi.hoisted(() => ({
  mockS3Send: vi.fn(),
  mockS3Config: { value: undefined as unknown },
}));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: class {
      constructor(config: unknown) {
        mockS3Config.value = config;
      }

      send(command: unknown) {
        return mockS3Send(command);
      }
    },
  };
});

function createFallback() {
  const deleteFallback = vi.fn<MediaStorage['delete']>(async () => {});
  const get = vi.fn<MediaStorage['get']>(async () => null);
  const getMetadata = vi.fn<MediaStorage['getMetadata']>(async () => null);
  const getRange = vi.fn<MediaStorage['getRange']>(async () => null);
  const fallback: MediaStorage = {
    put: async () => ({ key: 'fallback.webp', publicUrl: '/api/media/avatars/fallback.webp' }),
    putAttachment: async () => ({ key: 'fallback.mp4', publicUrl: '/api/media/files/fallback.mp4' }),
    setOwner: async () => false,
    delete: deleteFallback,
    get,
    getMetadata,
    getRange,
  };
  return { fallback, delete: deleteFallback, get, getMetadata, getRange };
}

function cookie(response: { headers: Record<string, string | string[] | undefined> }) {
  const value = response.headers['set-cookie'];
  return Array.isArray(value) ? value.join('; ') : value ?? '';
}

async function register(name: string) {
  const email = `${name.toLowerCase()}@example.com`;
  await request(app).post('/api/auth/register').send({ name, email, password: 'Password123', communityRulesAccepted: true });
  const login = await request(app).post('/api/auth/login').send({ email, password: 'Password123' });
  return { auth: cookie(login), user: login.body.user };
}

describe('Backblaze B2 media storage', () => {
  const objects = new Map<string, { bytes: Buffer; contentType: string; metadata: Record<string, string> }>();
  const {
    fallback,
    delete: fallbackDelete,
    get: fallbackGet,
    getMetadata: fallbackGetMetadata,
    getRange: fallbackGetRange,
  } = createFallback();
  let storage: B2MediaStorage;

  beforeEach(() => {
    objects.clear();
    fallbackGet.mockReset().mockResolvedValue(null);
    fallbackGetMetadata.mockReset().mockResolvedValue(null);
    fallbackGetRange.mockReset().mockResolvedValue(null);
    fallbackDelete.mockReset().mockResolvedValue(undefined);
    mockS3Send.mockReset();
    mockS3Config.value = undefined;
    mockS3Send.mockImplementation(async (command: unknown) => {
      if (command instanceof PutObjectCommand) {
        const { Key, Body, ContentType, Metadata } = command.input;
        objects.set(Key!, {
          bytes: Buffer.from(Body as Uint8Array),
          contentType: ContentType!,
          metadata: Metadata ?? {},
        });
        return {};
      }
      if (command instanceof CopyObjectCommand) {
        const sourceKey = command.input.CopySource?.split('/').pop();
        const object = sourceKey ? objects.get(sourceKey) : undefined;
        if (!object) throw Object.assign(new Error('Not found'), { name: 'NoSuchKey' });
        objects.set(command.input.Key!, {
          ...object,
          contentType: command.input.ContentType ?? object.contentType,
          metadata: command.input.Metadata ?? {},
        });
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw Object.assign(new Error('Not found'), { name: 'NoSuchKey' });
        return {
          ContentLength: object.bytes.length,
          ContentType: object.contentType,
          Metadata: object.metadata,
        };
      }
      if (command instanceof GetObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw Object.assign(new Error('Not found'), { name: 'NoSuchKey' });
        const range = command.input.Range && /^bytes=(\d+)-(\d+)$/.exec(command.input.Range);
        const bytes = range
          ? object.bytes.subarray(Number(range[1]), Number(range[2]) + 1)
          : object.bytes;
        return {
          Body: { transformToByteArray: async () => bytes },
          ContentType: object.contentType,
          Metadata: object.metadata,
        };
      }
      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key!);
        return {};
      }
      throw new Error('Unexpected S3 command.');
    });
    storage = new B2MediaStorage(new S3Client({ region: 'eu-central-003' }), 'private-media', fallback);
    installMediaStorage(storage);
    fallbackStore.clear();
    socialStore.clear();
    clearCommand2AStores();
  });

  it('requires all B2 settings together, validates the HTTPS endpoint, and configures the S3 client', () => {
    const config = {
      NODE_ENV: 'test',
      MEDIA_STORAGE_B2_BUCKET: 'private-media',
      MEDIA_STORAGE_B2_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com',
      MEDIA_STORAGE_B2_KEY_ID: 'test-key-id',
      MEDIA_STORAGE_B2_APPLICATION_KEY: 'test-application-key',
    };
    expect(envSchema.safeParse(config).success).toBe(true);
    expect(envSchema.safeParse({ NODE_ENV: 'test', MEDIA_STORAGE_B2_BUCKET: 'private-media' }).success).toBe(false);
    expect(envSchema.safeParse({ ...config, MEDIA_STORAGE_B2_ENDPOINT: 'ftp://s3.eu-central-003.backblazeb2.com' }).success).toBe(false);
    expect(envSchema.safeParse({
      ...config,
      NODE_ENV: 'production',
      MEDIA_STORAGE_B2_ENDPOINT: 'http://s3.eu-central-003.backblazeb2.com',
    }).success).toBe(false);

    createB2S3Client(config.MEDIA_STORAGE_B2_ENDPOINT, config.MEDIA_STORAGE_B2_KEY_ID, config.MEDIA_STORAGE_B2_APPLICATION_KEY);
    expect(mockS3Config.value).toEqual({
      region: 'eu-central-003',
      endpoint: config.MEDIA_STORAGE_B2_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.MEDIA_STORAGE_B2_KEY_ID,
        secretAccessKey: config.MEDIA_STORAGE_B2_APPLICATION_KEY,
      },
    });
  });

  it('uploads private objects with owner metadata and supports full and ranged downloads', async () => {
    const bytes = Buffer.from('private video data');
    const stored = await storage.putAttachment(bytes, 'video/mp4', 'mp4', 'owner-1');

    expect(objects.get(stored.key)).toMatchObject({
      bytes,
      contentType: 'video/mp4',
      metadata: { 'owner-user-id': 'owner-1' },
    });
    expect(mockS3Send.mock.calls[0]?.[0]).not.toHaveProperty('input.ACL');
    expect(await storage.getMetadata(stored.key)).toEqual({
      size: bytes.length,
      contentType: 'video/mp4',
      ownerUserId: 'owner-1',
    });
    expect(await storage.get(stored.key)).toEqual({
      bytes,
      contentType: 'video/mp4',
      ownerUserId: 'owner-1',
    });
    expect(await storage.getRange(stored.key, 2, 5)).toEqual(Buffer.from('ivate'));
    expect(mockS3Send.mock.calls.at(-1)?.[0]).toMatchObject({
      input: { Bucket: 'private-media', Key: stored.key, Range: 'bytes=2-6' },
    });
    expect(fallbackGet).not.toHaveBeenCalled();
  });

  it('falls back to BYTEA for objects that are not in B2', async () => {
    const legacy = { bytes: Buffer.from('legacy bytes'), contentType: 'video/mp4', ownerUserId: 'owner-1' };
    fallbackGet.mockResolvedValue(legacy);
    fallbackGetMetadata.mockResolvedValue({ size: legacy.bytes.length, contentType: legacy.contentType, ownerUserId: legacy.ownerUserId });
    fallbackGetRange.mockResolvedValue(legacy.bytes.subarray(0, 6));

    await expect(storage.get('legacy.mp4')).resolves.toEqual(legacy);
    await expect(storage.getMetadata('legacy.mp4')).resolves.toEqual({
      size: legacy.bytes.length,
      contentType: legacy.contentType,
      ownerUserId: legacy.ownerUserId,
    });
    await expect(storage.getRange('legacy.mp4', 0, 6)).resolves.toEqual(Buffer.from('legacy'));
    expect(fallbackGet).toHaveBeenCalledWith('legacy.mp4');
    expect(fallbackGetMetadata).toHaveBeenCalledWith('legacy.mp4');
    expect(fallbackGetRange).toHaveBeenCalledWith('legacy.mp4', 0, 6);
  });

  it('deletes from B2 and Neon BYTEA', async () => {
    const stored = await storage.putAttachment(Buffer.from('delete me'), 'video/mp4', 'mp4', 'owner-1');

    await storage.delete(stored.key);

    expect(objects.has(stored.key)).toBe(false);
    expect(fallbackDelete).toHaveBeenCalledWith(stored.key);
  });

  it('surfaces B2 errors without silently falling back to BYTEA', async () => {
    const error = new Error('B2 unavailable');
    mockS3Send.mockRejectedValueOnce(error);
    await expect(storage.putAttachment(Buffer.from('upload'), 'video/mp4', 'mp4', 'owner-1')).rejects.toBe(error);

    mockS3Send.mockRejectedValueOnce(error);
    await expect(storage.get('existing.mp4')).rejects.toBe(error);
    expect(fallbackGet).not.toHaveBeenCalled();

    mockS3Send.mockRejectedValueOnce(error);
    await expect(storage.delete('existing.mp4')).rejects.toBe(error);
    expect(fallbackDelete).not.toHaveBeenCalled();
  });

  it('transfers unowned object metadata with CopyObject and replaces owner metadata', async () => {
    const stored = await storage.put(Buffer.from('avatar'), 'image/webp');

    await expect(storage.setOwner(stored.key, 'owner-2')).resolves.toBe(true);

    expect(objects.get(stored.key)?.metadata).toEqual({ 'owner-user-id': 'owner-2' });
    const copyCommand = mockS3Send.mock.calls.find(([command]) => command instanceof CopyObjectCommand)?.[0] as CopyObjectCommand;
    expect(copyCommand.input).toMatchObject({
      Bucket: 'private-media',
      Key: stored.key,
      MetadataDirective: 'REPLACE',
      Metadata: { 'owner-user-id': 'owner-2' },
    });
  });

  it('verifies size, SHA-256, ContentType, and owner metadata against Neon', async () => {
    const client = new S3Client({ region: 'eu-central-003' });
    const row = {
      key: 'verification.mp4',
      bytes: new Uint8Array([0, 1, 2, 3]),
      contentType: 'video/mp4',
      ownerUserId: 'owner-1',
    };
    objects.set(row.key, {
      bytes: Buffer.from(row.bytes),
      contentType: row.contentType,
      metadata: { 'owner-user-id': row.ownerUserId },
    });
    await expect(verifyB2Object(client, 'private-media', row)).resolves.toBeUndefined();

    const incorrectObjects: Array<{
      bytes: Buffer;
      contentType: string;
      metadata: Record<string, string>;
      mismatch: string;
    }> = [
      { bytes: Buffer.from([0, 1, 2]), contentType: row.contentType, metadata: { 'owner-user-id': row.ownerUserId }, mismatch: 'size' },
      { bytes: Buffer.from([0, 1, 2, 4]), contentType: row.contentType, metadata: { 'owner-user-id': row.ownerUserId }, mismatch: 'SHA-256' },
      { bytes: Buffer.from(row.bytes), contentType: 'application/octet-stream', metadata: { 'owner-user-id': row.ownerUserId }, mismatch: 'ContentType' },
      { bytes: Buffer.from(row.bytes), contentType: row.contentType, metadata: { 'owner-user-id': 'wrong-owner' }, mismatch: 'owner-user-id metadata' },
      { bytes: Buffer.from(row.bytes), contentType: row.contentType, metadata: {}, mismatch: 'owner-user-id metadata' },
    ];
    for (const [index, object] of incorrectObjects.entries()) {
      const key = `incorrect-${index}.mp4`;
      objects.set(key, object);
      let verificationError: unknown;
      try {
        await verifyB2Object(client, 'private-media', { ...row, key });
      } catch (error) {
        verificationError = error;
      }
      expect(verificationError).toBeInstanceOf(MediaVerificationMismatchError);
      expect(verificationError).toMatchObject({
        message: expect.stringContaining(object.mismatch),
      });
    }

    const unownedRow = { ...row, key: 'unowned.mp4', ownerUserId: null };
    objects.set(unownedRow.key, {
      bytes: Buffer.from(row.bytes),
      contentType: row.contentType,
      metadata: {},
    });
    await expect(verifyB2Object(client, 'private-media', unownedRow)).resolves.toBeUndefined();
  });

  it('repairs existing objects with incorrect metadata and counts only successful repairs', async () => {
    const client = new S3Client({ region: 'eu-central-003' });
    const row = {
      key: '33333333-3333-4333-8333-333333333333.mp4',
      bytes: new Uint8Array([0, 1, 2, 3]),
      contentType: 'video/mp4',
      ownerUserId: 'owner-1',
    };
    objects.set(row.key, {
      bytes: Buffer.from(row.bytes),
      contentType: row.contentType,
      metadata: { 'owner-user-id': 'wrong-owner' },
    });
    let listed = false;

    const result = await migrateNeonMediaToB2({
      listBatch: async () => {
        if (listed) return [];
        listed = true;
        return [row];
      },
      put: async (candidate) => {
        await client.send(new PutObjectCommand({
          Bucket: 'private-media',
          Key: candidate.key,
          Body: Buffer.from(candidate.bytes),
          ContentType: candidate.contentType,
          Metadata: candidate.ownerUserId ? { 'owner-user-id': candidate.ownerUserId } : {},
        }));
      },
      verify: (candidate) => verifyB2Object(client, 'private-media', candidate),
    });

    expect(result).toEqual({ scanned: 1, uploaded: 1, verified: 1, mismatched: 1 });
    expect(objects.get(row.key)).toMatchObject({
      bytes: Buffer.from(row.bytes),
      contentType: row.contentType,
      metadata: { 'owner-user-id': row.ownerUserId },
    });
    expect(mockS3Send.mock.calls.some(([command]) => command instanceof DeleteObjectCommand)).toBe(false);
    expect(row.bytes).toEqual(new Uint8Array([0, 1, 2, 3]));
  });

  it('migrates missing Neon rows idempotently and retries transient uploads', async () => {
    const row = {
      key: '11111111-1111-4111-8111-111111111111.mp4',
      bytes: new Uint8Array([0, 1, 2, 3]),
      contentType: 'video/mp4',
      ownerUserId: 'owner-1',
    };
    let listed = false;
    let verifyCount = 0;
    let uploadCount = 0;

    const result = await migrateNeonMediaToB2({
      listBatch: async (cursor) => {
        if (listed) return [];
        listed = true;
        expect(cursor).toBeUndefined();
        return [row];
      },
      put: async () => {
        uploadCount += 1;
        if (uploadCount === 1) throw Object.assign(new Error('temporary upload failure'), { code: 'ECONNRESET' });
      },
      verify: async (candidate) => {
        verifyCount += 1;
        if (verifyCount === 1) {
          const missing = Object.assign(new Error('Not found'), { name: 'NoSuchKey' });
          throw missing;
        }
        expect(candidate.bytes).toEqual(row.bytes);
      },
    });

    expect(result).toEqual({ scanned: 1, uploaded: 1, verified: 1, mismatched: 1 });
    expect(uploadCount).toBe(2);
  });

  it('resumes an interrupted migration idempotently with a configurable small batch', async () => {
    const rows = [
      { key: '44444444-4444-4444-8444-444444444444.mp4', bytes: new Uint8Array([1]), contentType: 'video/mp4', ownerUserId: 'owner-1' },
      { key: '55555555-5555-4555-8555-555555555555.mp4', bytes: new Uint8Array([2]), contentType: 'video/mp4', ownerUserId: 'owner-2' },
    ];
    const stored = new Map<string, Uint8Array>();
    let interrupted = false;
    let puts = 0;
    const dependencies = {
      listBatch: async (cursor: string | undefined, batchSize: number) => {
        expect(batchSize).toBe(1);
        const remaining = rows.filter((row) => !cursor || row.key > cursor);
        return remaining.slice(0, batchSize);
      },
      put: async (row: typeof rows[number]) => {
        puts += 1;
        if (!interrupted && row.key === rows[1]!.key) {
          interrupted = true;
          throw new Error('simulated interruption');
        }
        stored.set(row.key, row.bytes);
      },
      verify: async (row: typeof rows[number]) => {
        if (!stored.has(row.key)) throw Object.assign(new Error('Not found'), { name: 'NoSuchKey' });
        expect(stored.get(row.key)).toEqual(row.bytes);
      },
    };

    await expect(migrateNeonMediaToB2(dependencies, 1)).rejects.toThrow('simulated interruption');
    const result = await migrateNeonMediaToB2(dependencies, 1);

    expect(result).toEqual({ scanned: 2, uploaded: 1, verified: 2, mismatched: 1 });
    expect(puts).toBe(3);
    expect(stored.get(rows[0]!.key)).toBe(rows[0]!.bytes);
    expect(stored.get(rows[1]!.key)).toBe(rows[1]!.bytes);
  });

  it('does not classify B2 authentication failures as missing objects during migration', async () => {
    const authError = Object.assign(new Error('Access denied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });
    const verify = vi.fn(async () => { throw authError; });
    const put = vi.fn(async () => {});

    await expect(migrateNeonMediaToB2({
      listBatch: async () => [{
        key: '22222222-2222-4222-8222-222222222222.mp4',
        bytes: new Uint8Array([1]),
        contentType: 'video/mp4',
        ownerUserId: 'owner-1',
      }],
      put,
      verify,
    })).rejects.toBe(authError);
    expect(verify).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
  });

  it('bounds retries for transient B2 service errors and validates batch size', async () => {
    const row = {
      key: '66666666-6666-4666-8666-666666666666.mp4',
      bytes: new Uint8Array([1]),
      contentType: 'video/mp4',
      ownerUserId: null,
    };
    const unavailable = Object.assign(new Error('B2 unavailable'), {
      $metadata: { httpStatusCode: 503 },
    });
    const verify = vi.fn(async () => { throw unavailable; });
    const dependencies = {
      listBatch: async () => [row],
      put: async () => {},
      verify,
    };

    await expect(migrateNeonMediaToB2(dependencies)).rejects.toBe(unavailable);
    expect(verify).toHaveBeenCalledTimes(4);
    await expect(migrateNeonMediaToB2(dependencies, 101)).rejects.toThrow(RangeError);
  });

  it('uses the existing authenticated media route for B2 uploads, authorization, HEAD, and byte ranges', async () => {
    const owner = await register('B2MediaOwner');
    const other = await register('B2MediaOther');
    const videoBytes = Buffer.from('0000ftypisom');
    const upload = await request(app)
      .post('/api/media/videos')
      .set('Cookie', owner.auth)
      .attach('file', videoBytes, { filename: 'clip.mp4', contentType: 'video/mp4' });

    expect(upload.status).toBe(201);
    expect(upload.body.mediaUrl).toMatch(/^\/api\/media\/files\/[0-9a-f-]{36}\.mp4$/);
    expect((await request(app).get(upload.body.mediaUrl).set('Cookie', other.auth)).status).toBe(404);
    expect((await request(app).get(upload.body.mediaUrl)).status).toBe(401);

    const partial = await request(app)
      .get(upload.body.mediaUrl)
      .set('Cookie', owner.auth)
      .set('Range', 'bytes=0-3');
    expect(partial.status).toBe(206);
    expect(partial.headers['content-type']).toContain('video/mp4');
    expect(partial.headers['content-range']).toBe(`bytes 0-3/${videoBytes.length}`);
    expect(Buffer.from(partial.body)).toEqual(videoBytes.subarray(0, 4));

    const full = await request(app).get(upload.body.mediaUrl).set('Cookie', owner.auth);
    expect(full.status).toBe(200);
    expect(Buffer.from(full.body)).toEqual(videoBytes);

    const head = await request(app).head(upload.body.mediaUrl).set('Cookie', owner.auth).set('Range', 'bytes=0-3');
    expect(head.status).toBe(206);
    expect(head.headers['content-range']).toBe(`bytes 0-3/${videoBytes.length}`);
    expect(head.headers['content-length']).toBe('4');
    expect(head.body).toEqual({});

    const imageBytes = await sharp({
      create: { width: 4, height: 4, channels: 3, background: '#3756a8' },
    }).png().toBuffer();
    const avatar = await request(app)
      .post('/api/media/uploads')
      .set('Cookie', owner.auth)
      .attach('file', imageBytes, { filename: 'avatar.png', contentType: 'image/png' });
    expect(avatar.status).toBe(201);
    expect((await request(app).get(avatar.body.mediaUrl).set('Cookie', owner.auth)).status).toBe(200);
    expect((await request(app).get(avatar.body.mediaUrl).set('Cookie', other.auth)).status).toBe(404);
  });
});
