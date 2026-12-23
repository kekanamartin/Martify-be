import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env';
import { decryptBuffer, encryptBuffer } from '../../lib/crypto';

/**
 * File storage abstraction. "public" files (product images) are readable by anyone at
 * PUBLIC_FILES_URL/<key>; "private" files (vendor documents, delivery photos) are encrypted before
 * they are stored and only streamed through an authorised endpoint.
 *
 * Two drivers, chosen with STORAGE_DRIVER:
 *   local  files on this computer's disk (development). The API serves /files/public itself.
 *   s3     any S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, Supabase Storage, MinIO). Used on Vercel.
 */
export type Visibility = 'public' | 'private';

export interface StoredFile {
  key: string;
  url: string | null;
  size: number;
  mimeType: string;
}

/** Where the browser sends a file directly (a short-lived signed address). */
export interface UploadTarget {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresInSeconds: number;
}

export interface StorageDriver {
  readonly name: 'local' | 's3';
  /** True when browsers can upload straight to the store (signed addresses). The local disk cannot do that. */
  readonly directUploads: boolean;
  put(visibility: Visibility, folder: string, originalName: string, data: Buffer, mimeType: string): Promise<StoredFile>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** The bytes exactly as stored, never decrypted. Used for files a browser has just uploaded and nobody has checked yet. */
  getRaw(key: string): Promise<Buffer>;
  putRaw(key: string, data: Buffer, mimeType: string): Promise<void>;
  /** Size in bytes of a stored object, or null when it does not exist. */
  sizeOf(key: string): Promise<number | null>;
  createUploadTarget(key: string, mimeType: string, size: number): Promise<UploadTarget>;
}

export const extOf = (name: string) => (path.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin').slice(0, 8);
const newKey = (visibility: Visibility, folder: string, originalName: string) =>
  `${visibility}/${folder.replace(/[^a-z0-9/_-]/gi, '')}/${crypto.randomUUID()}${extOf(originalName)}`;

/** The public address of a stored public file. */
export const publicFileUrl = (key: string) => `${env.PUBLIC_FILES_URL}/${key}`;

/** What a public file key looks like (…/public/<folder>/<uuid>.<ext>). */
const PUBLIC_KEY_AT_END = /\/(public\/[a-z0-9/_-]+\/[0-9a-f-]{36}\.[a-z0-9]+)$/i;

/**
 * Product image addresses are saved with the file-store address of the day. If that address changes (a new domain or bucket,
 * or an address saved on a developer's computer) this rebuilds it from the current PUBLIC_FILES_URL. Other addresses
 * (the bundled /images/... photos, outside links) are returned unchanged.
 */
export function normalisePublicUrl<T extends string | null | undefined>(url: T): T {
  if (!url || !/^https?:\/\//i.test(url) || url.startsWith(`${env.PUBLIC_FILES_URL}/`)) return url;
  const m = PUBLIC_KEY_AT_END.exec(url.split(/[?#]/)[0]);
  return (m ? publicFileUrl(m[1]) : url) as T;
}

/** The storage key inside a public file address, or null when the address is not one of ours. */
export function keyFromPublicUrl(url: string): string | null {
  if (url.startsWith(`${env.PUBLIC_FILES_URL}/`)) return url.slice(env.PUBLIC_FILES_URL.length + 1);
  const m = /^https?:\/\//i.test(url) ? PUBLIC_KEY_AT_END.exec(url.split(/[?#]/)[0]) : null;
  return m ? m[1] : null;
}

// ───────────────────────────── local disk

export class LocalDiskStorage implements StorageDriver {
  readonly name = 'local' as const;
  readonly directUploads = false;
  constructor(private root = path.resolve(env.STORAGE_LOCAL_DIR)) {}

  private resolve(key: string) {
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root + path.sep)) throw new Error('Invalid storage key');
    return full;
  }

  async put(visibility: Visibility, folder: string, originalName: string, data: Buffer, mimeType: string) {
    const key = newKey(visibility, folder, originalName);
    // Private files (identity documents, proof of address, bank letters, delivery photos) are encrypted on disk.
    await this.putRaw(key, visibility === 'private' ? encryptBuffer(data) : data, mimeType);
    return { key, url: visibility === 'public' ? publicFileUrl(key) : null, size: data.length, mimeType };
  }

  async get(key: string) {
    const raw = await this.getRaw(key);
    return key.startsWith('private/') ? decryptBuffer(raw) : raw;
  }

  async delete(key: string) {
    await fs.rm(this.resolve(key), { force: true });
  }

  async getRaw(key: string) {
    return fs.readFile(this.resolve(key));
  }

  async putRaw(key: string, data: Buffer, _mimeType?: string) {
    const full = this.resolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data);
  }

  async sizeOf(key: string) {
    try { return (await fs.stat(this.resolve(key))).size; } catch { return null; }
  }

  async createUploadTarget(): Promise<UploadTarget> {
    throw new Error('Direct uploads need STORAGE_DRIVER=s3');
  }

  get rootDir() {
    return this.root;
  }
}

// ───────────────────────────── S3-compatible bucket

const isMissing = (err: unknown) => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
};

export class S3Storage implements StorageDriver {
  readonly name = 's3' as const;
  readonly directUploads = true;
  private readonly bucket: string;
  private readonly client: S3Client;

  /** A ready-made client can be passed in (the automated tests do); otherwise one is built from the S3_* settings. */
  constructor(client?: S3Client) {
    if (!env.S3_BUCKET) throw new Error('STORAGE_DRIVER=s3 needs S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (and S3_ENDPOINT, S3_REGION as your provider says)');
    this.bucket = env.S3_BUCKET;
    this.client =
      client ??
      new S3Client({
        region: env.S3_REGION || (env.S3_ENDPOINT ? 'auto' : 'us-east-1'),
        ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
        forcePathStyle: env.S3_FORCE_PATH_STYLE,
        credentials: env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } : undefined,
        // Newer SDK versions add checksum headers that some S3-compatible stores and browsers' signed uploads do not expect.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
  }

  async put(visibility: Visibility, folder: string, originalName: string, data: Buffer, mimeType: string) {
    const key = newKey(visibility, folder, originalName);
    await this.putRaw(key, visibility === 'private' ? encryptBuffer(data) : data, visibility === 'private' ? 'application/octet-stream' : mimeType);
    return { key, url: visibility === 'public' ? publicFileUrl(key) : null, size: data.length, mimeType };
  }

  async putRaw(key: string, data: Buffer, mimeType: string) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: data,
      ContentType: mimeType,
      ...(key.startsWith('public/') ? { CacheControl: 'public, max-age=604800' } : {}),
    }));
  }

  async getRaw(key: string) {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await out.Body!.transformToByteArray());
  }

  async get(key: string) {
    const raw = await this.getRaw(key);
    return key.startsWith('private/') ? decryptBuffer(raw) : raw;
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async sizeOf(key: string) {
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return out.ContentLength ?? 0;
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  /** A signed PUT address that only accepts this key, this content type and this exact size, for ten minutes. */
  async createUploadTarget(key: string, mimeType: string, size: number): Promise<UploadTarget> {
    const expiresIn = 600;
    const url = await getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: mimeType, ContentLength: size }), {
      expiresIn,
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    return { url, method: 'PUT', headers: { 'Content-Type': mimeType }, expiresInSeconds: expiresIn };
  }
}

export const storage: StorageDriver = env.STORAGE_DRIVER === 's3' ? new S3Storage() : new LocalDiskStorage();
export const localRoot = path.resolve(env.STORAGE_LOCAL_DIR);
