import { createHash, randomUUID } from 'node:crypto';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import env from '../config/env.js';
import { isDatabaseAvailable, prisma } from '../lib/prisma.js';
import { socialStore } from './socialStore.js';

export interface MediaStorage {
  put(bytes: Buffer, contentType: string, ownerUserId?: string): Promise<{ key: string; publicUrl: string }>;
  putAttachment(bytes: Buffer, contentType: string, extension: string, ownerUserId: string, key?: string): Promise<{ key: string; publicUrl: string }>;
  setOwner(key: string, ownerUserId: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  get(key: string): Promise<{ bytes: Buffer; contentType: string; ownerUserId: string | null } | null>;
  getMetadata(key: string): Promise<{ size: number; contentType: string; ownerUserId: string | null } | null>;
  getRange(key: string, start: number, length: number): Promise<Buffer | null>;
}

export class MediaStorageUnavailableError extends Error {
  constructor() {
    super('Persistent object storage is not configured.');
    this.name = 'MediaStorageUnavailableError';
  }
}

class MemoryMediaStorage implements MediaStorage {
  private readonly objects = new Map<string, { bytes: Buffer; contentType: string; ownerUserId: string | null }>();

  async put(bytes: Buffer, contentType: string, ownerUserId?: string) {
    const key = `${randomUUID()}.webp`;
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType, ownerUserId: ownerUserId ?? null });
    return { key, publicUrl: `/api/media/avatars/${key}` };
  }

  async putAttachment(bytes: Buffer, contentType: string, extension: string, ownerUserId: string, key?: string) {
    const storedKey = key ?? `${randomUUID()}.${extension}`;
    this.objects.set(storedKey, { bytes: Buffer.from(bytes), contentType, ownerUserId });
    return { key: storedKey, publicUrl: `/api/media/files/${storedKey}` };
  }

  async delete(key: string) {
    this.objects.delete(key);
  }

  async setOwner(key: string, ownerUserId: string) {
    const object = this.objects.get(key);
    if (!object || object.ownerUserId !== null) return false;
    object.ownerUserId = ownerUserId;
    return true;
  }

  async get(key: string) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      bytes: Buffer.from(object.bytes),
      contentType: object.contentType,
      ownerUserId: object.ownerUserId,
    };
  }

  async getMetadata(key: string) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      size: object.bytes.length,
      contentType: object.contentType,
      ownerUserId: object.ownerUserId,
    };
  }

  async getRange(key: string, start: number, length: number) {
    const object = this.objects.get(key);
    if (!object) return null;
    return Buffer.from(object.bytes.subarray(start, start + length));
  }
}

class DatabaseMediaStorage implements MediaStorage {
  async put(bytes: Buffer, contentType: string, ownerUserId?: string) {
    const key = `${randomUUID()}.webp`;
    const mediaBytes = new Uint8Array(bytes);

    await prisma.registrationMediaObject.create({
      data: {
        key,
        bytes: mediaBytes,
        contentType,
        ownerUserId,
      },
    });

    return {
      key,
      publicUrl: `/api/media/avatars/${key}`,
    };
  }

  async putAttachment(bytes: Buffer, contentType: string, extension: string, ownerUserId: string, key?: string) {
    const storedKey = key ?? `${randomUUID()}.${extension}`;
    const mediaBytes = new Uint8Array(bytes);
    await prisma.registrationMediaObject.upsert({
      where: { key: storedKey },
      create: {
        key: storedKey,
        bytes: mediaBytes,
        contentType,
        ownerUserId,
      },
      update: {
        bytes: mediaBytes,
        contentType,
        ownerUserId,
      },
    });
    return { key: storedKey, publicUrl: `/api/media/files/${storedKey}` };
  }

  async delete(key: string) {
    await prisma.registrationMediaObject.deleteMany({
      where: { key },
    });
  }

  async setOwner(key: string, ownerUserId: string) {
    const result = await prisma.registrationMediaObject.updateMany({
      where: { key, ownerUserId: null },
      data: { ownerUserId },
    });
    return result.count === 1;
  }

  async get(key: string) {
    const object = await prisma.registrationMediaObject.findUnique({
      where: { key },
      select: {
        bytes: true,
        contentType: true,
        ownerUserId: true,
      },
    });

    if (!object) return null;

    return {
      bytes: Buffer.from(object.bytes),
      contentType: object.contentType,
      ownerUserId: object.ownerUserId,
    };
  }

  async getMetadata(key: string) {
    const objects = await prisma.$queryRaw<Array<{
      size: number;
      contentType: string;
      ownerUserId: string | null;
    }>>`
      SELECT octet_length("bytes")::integer AS "size", "contentType", "ownerUserId"
      FROM "RegistrationMediaObject"
      WHERE "key" = ${key}
    `;
    return objects[0] ?? null;
  }

  async getRange(key: string, start: number, length: number) {
    const objects = await prisma.$queryRaw<Array<{ bytes: Uint8Array }>>`
      SELECT substring("bytes" FROM ${start + 1}::integer FOR ${length}::integer) AS "bytes"
      FROM "RegistrationMediaObject"
      WHERE "key" = ${key}
    `;
    const object = objects[0];
    return object ? Buffer.from(object.bytes) : null;
  }
}

export class B2MediaStorage implements MediaStorage {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly fallback: MediaStorage,
  ) {}

  async put(bytes: Buffer, contentType: string, ownerUserId?: string) {
    const key = `${randomUUID()}.webp`;
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: bytes,
      ContentType: contentType,
      Metadata: ownerUserId ? { 'owner-user-id': ownerUserId } : {},
    }));
    return { key, publicUrl: `/api/media/avatars/${key}` };
  }

  async putAttachment(bytes: Buffer, contentType: string, extension: string, ownerUserId: string, key?: string) {
    const storedKey = key ?? `${randomUUID()}.${extension}`;
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: storedKey,
      Body: bytes,
      ContentType: contentType,
      Metadata: { 'owner-user-id': ownerUserId },
    }));
    return { key: storedKey, publicUrl: `/api/media/files/${storedKey}` };
  }

  async setOwner(key: string, ownerUserId: string) {
    const existing = await this.head(key);
    if (!existing) return this.fallback.setOwner(key, ownerUserId);
    if (existing.ownerUserId !== null) return false;
    await this.client.send(new CopyObjectCommand({
      Bucket: this.bucket,
      Key: key,
      CopySource: `${encodeURIComponent(this.bucket)}/${encodeS3Key(key)}`,
      MetadataDirective: 'REPLACE',
      Metadata: { 'owner-user-id': ownerUserId },
      ContentType: existing.contentType,
    }));
    return true;
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    await this.fallback.delete(key);
  }

  async get(key: string) {
    const object = await this.getObject(key);
    return object ?? this.fallback.get(key);
  }

  async getMetadata(key: string) {
    const object = await this.head(key);
    return object
      ? { size: object.size, contentType: object.contentType, ownerUserId: object.ownerUserId }
      : this.fallback.getMetadata(key);
  }

  async getRange(key: string, start: number, length: number) {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new RangeError('Media byte range must use non-negative safe integers.');
    }
    if (length === 0) return Buffer.alloc(0);
    const end = start + length - 1;
    if (!Number.isSafeInteger(end)) throw new RangeError('Media byte range exceeds the safe integer limit.');
    const object = await this.getObject(key, `bytes=${start}-${end}`);
    return object ? object.bytes : this.fallback.getRange(key, start, length);
  }

  private async getObject(key: string, range?: string) {
    try {
      const response = await this.client.send(new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }));
      if (!response.Body) throw new Error(`B2 object ${key} has no body.`);
      return {
        bytes: Buffer.from(await response.Body.transformToByteArray()),
        contentType: response.ContentType ?? 'application/octet-stream',
        ownerUserId: response.Metadata?.['owner-user-id'] ?? null,
      };
    } catch (error) {
      if (isObjectNotFound(error)) return null;
      throw error;
    }
  }

  private async head(key: string) {
    try {
      const response = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      if (response.ContentLength === undefined || !response.ContentType) {
        throw new Error(`B2 object ${key} is missing required content metadata.`);
      }
      return {
        size: response.ContentLength,
        contentType: response.ContentType,
        ownerUserId: response.Metadata?.['owner-user-id'] ?? null,
        metadata: response.Metadata ?? {},
      };
    } catch (error) {
      if (isObjectNotFound(error)) return null;
      throw error;
    }
  }
}

function encodeS3Key(key: string) {
  return key.split('/').map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
}

function isObjectNotFound(error: unknown) {
  if (!(error instanceof Error)) return false;
  const metadata = '$metadata' in error ? error.$metadata : undefined;
  const statusCode = metadata && typeof metadata === 'object' && 'httpStatusCode' in metadata
    ? metadata.httpStatusCode
    : undefined;
  return statusCode === 404 || error.name === 'NoSuchKey' || error.name === 'NotFound';
}

export function createB2S3Client(endpoint: string, keyId: string, applicationKey: string) {
  return new S3Client({
    region: 'eu-central-003',
    endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: keyId,
      secretAccessKey: applicationKey,
    },
  });
}

let installedStorage: MediaStorage | null = null;
const memoryStorage = new MemoryMediaStorage();
const databaseStorage = new DatabaseMediaStorage();
const b2Storage = env.MEDIA_STORAGE_B2_BUCKET
  && env.MEDIA_STORAGE_B2_ENDPOINT
  && env.MEDIA_STORAGE_B2_KEY_ID
  && env.MEDIA_STORAGE_B2_APPLICATION_KEY
  ? new B2MediaStorage(
    createB2S3Client(
      env.MEDIA_STORAGE_B2_ENDPOINT,
      env.MEDIA_STORAGE_B2_KEY_ID,
      env.MEDIA_STORAGE_B2_APPLICATION_KEY,
    ),
    env.MEDIA_STORAGE_B2_BUCKET,
    databaseStorage,
  )
  : null;

export function installMediaStorage(storage: MediaStorage | null) {
  installedStorage = storage;
}

export function getMediaStorage(nodeEnv: string): MediaStorage {
  if (nodeEnv === 'production') return b2Storage ?? databaseStorage;
  if (installedStorage) return installedStorage;
  if (b2Storage) return b2Storage;
  if (nodeEnv === 'test' || process.env.VITEST === 'true') return memoryStorage;
  return databaseStorage;
}

export function mediaKeyFromUrl(url: string) {
  const match = /^\/api\/media\/avatars\/([0-9a-f-]{36}\.webp)$/.exec(url);
  return match?.[1] ?? null;
}

export function attachmentMediaKeyFromUrl(url: string) {
  const match = /^\/api\/media\/files\/([0-9a-f-]{36}\.(?:webm|mp4|ogg|mp3|m4a|pdf|docx))$/.exec(url);
  return match?.[1] ?? null;
}

export function imageFileMediaKeyFromUrl(url: string) {
  const match = /^\/api\/media\/files\/([0-9a-f-]{36}\.(?:jpe?g|png|webp))$/.exec(url);
  return match?.[1] ?? null;
}

export function audioMediaKeyFromUrl(url: string) {
  const match = /^\/api\/media\/files\/([0-9a-f-]{36}\.(?:mp3|m4a))$/.exec(url);
  return match?.[1] ?? null;
}

export function videoMediaKeyFromUrl(url: string) {
  const match = /^\/api\/media\/files\/([0-9a-f-]{36}\.(?:webm|mp4|ogg))$/.exec(url);
  return match?.[1] ?? null;
}

export function liveReplayMediaKey(liveId: string, extension: string) {
  const hash = createHash('sha256').update(`novachat-live-replay:${liveId}`).digest('hex').slice(0, 32);
  const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20)}`;
  return `${uuid}.${extension}`;
}

export async function uploadedMediaBelongsTo(url: string, userId: string, nodeEnv: string) {
  if (!url.startsWith('/api/media/')) return true;
  const key = mediaKeyFromUrl(url) ?? imageFileMediaKeyFromUrl(url) ?? attachmentMediaKeyFromUrl(url);
  if (!key) return false;

  const object = await getMediaStorage(nodeEnv).get(key);
  if (object?.ownerUserId === userId) return true;
  if (object && object.ownerUserId !== null && object.ownerUserId !== userId) return false;

  if (!(await isDatabaseAvailable())) {
    return object?.ownerUserId === userId
      || socialStore.state.profiles.some((profile) => profile.userId === userId && (profile.avatarUrl === url || profile.coverUrl === url))
      || socialStore.state.posts.some((post) => post.authorId === userId && post.imageUrl === url)
      || socialStore.state.stories.some((story) => story.authorId === userId && story.mediaUrl === url)
      || socialStore.state.messages.some((message) => message.senderId === userId && message.mediaUrl === url);
  }

  const [profile, posts, stories, message] = await Promise.all([
    prisma.profile.findFirst({
      where: { userId, OR: [{ avatarUrl: url }, { coverUrl: url }] },
      select: { id: true },
    }),
    prisma.post.findMany({
      where: { authorId: userId, imageUrl: url },
      select: { id: true },
    }),
    prisma.story.findFirst({
      where: { authorId: userId, mediaUrl: url },
      select: { id: true },
    }),
    prisma.message.findFirst({
      where: { senderId: userId, mediaUrl: url },
      select: { id: true },
    }),
  ]);

  return Boolean(object?.ownerUserId === userId || profile || posts.length || stories || message);
}

export async function uploadedVideoBelongsTo(url: string, userId: string, nodeEnv: string) {
  const key = videoMediaKeyFromUrl(url);
  if (!key) return false;
  const object = await getMediaStorage(nodeEnv).get(key);
  return object?.ownerUserId === userId && object.contentType.startsWith('video/');
}
