import crypto from 'node:crypto';
import { z } from 'zod';
import { storage, type UploadTarget } from '../../services/storage';
import { fileMatchesType } from '../../middleware/upload';
import { unprocessable } from '../../lib/errors';

/**
 * Direct-to-storage uploads. Vercel refuses request bodies above about 4.5 MB, so photos and documents must not travel
 * through the API. Instead:
 *   1. The browser asks the API for a signed upload address (presign). The API only checks the claim: type, size, count.
 *   2. The browser sends the file straight to the bucket, into the "incoming/" folder.
 *   3. The browser tells the API it is done (finalize). The API reads the file back, checks its real size and its real
 *      type (the first bytes), then stores it properly (private documents are encrypted) and removes the incoming copy.
 * Nothing in "incoming/" is ever served or trusted before step 3.
 */
export type UploadPurpose = 'product-image' | 'vendor-document' | 'application-document';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const DOC_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];

export const UPLOAD_RULES: Record<UploadPurpose, { types: string[]; maxBytes: number; maxFiles: number }> = {
  'product-image': { types: IMAGE_TYPES, maxBytes: 5 * 1024 * 1024, maxFiles: 8 },
  'vendor-document': { types: DOC_TYPES, maxBytes: 10 * 1024 * 1024, maxFiles: 8 },
  'application-document': { types: DOC_TYPES, maxBytes: 10 * 1024 * 1024, maxFiles: 8 },
};

const EXT_BY_TYPE: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' };
const TYPE_BY_EXT: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf' };

export const presignBody = z.object({
  files: z.array(z.object({
    name: z.string().trim().min(1).max(200),
    type: z.string().trim().max(100),
    size: z.number().int().positive(),
  })).min(1).max(8),
});

export const finalizeBody = z.object({
  uploads: z.array(z.object({ uploadId: z.string().trim().min(10).max(200), name: z.string().trim().max(200).default('file') })).min(1).max(8),
});

export interface PresignedItem {
  /** Pass this back when the upload is done. */
  uploadId: string;
  name: string;
  target: UploadTarget;
}

const SCOPE = /^[0-9a-z-]{1,40}$/i;

/** `scope` ties an upload to the person who asked for it (the vendor's id), or "anon" for the public application form. */
export async function presign(purpose: UploadPurpose, scope: string, files: z.infer<typeof presignBody>['files']): Promise<PresignedItem[]> {
  const rule = UPLOAD_RULES[purpose];
  if (files.length > rule.maxFiles) throw unprocessable(`You can upload up to ${rule.maxFiles} files at a time.`);
  const items: PresignedItem[] = [];
  for (const f of files) {
    if (!rule.types.includes(f.type)) throw unprocessable(`"${f.name.slice(0, 80)}": this kind of file is not allowed here.`);
    if (f.size > rule.maxBytes) throw unprocessable(`"${f.name.slice(0, 80)}" is too large (up to ${Math.round(rule.maxBytes / 1024 / 1024)} MB).`);
    const key = `incoming/${purpose}/${scope}/${crypto.randomUUID()}${EXT_BY_TYPE[f.type]}`;
    items.push({ uploadId: key, name: f.name, target: await storage.createUploadTarget(key, f.type, f.size) });
  }
  return items;
}

export interface StagedFile {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
  size: number;
  uploadId: string;
}

/** Reads one uploaded file back from the bucket and checks it. Throws a plain 422 if anything is wrong. */
export async function loadStaged(purpose: UploadPurpose, scope: string, uploadId: string, originalName: string): Promise<StagedFile> {
  if (!SCOPE.test(scope)) throw unprocessable('This upload cannot be used.');
  const pattern = new RegExp(`^incoming/${purpose}/${scope}/[0-9a-f-]{36}\\.(jpg|png|webp|pdf)$`);
  const m = pattern.exec(uploadId);
  const label = `"${originalName.slice(0, 80)}"`;
  if (!m) throw unprocessable(`${label} was not uploaded correctly. Please choose it again.`);
  const rule = UPLOAD_RULES[purpose];
  const type = TYPE_BY_EXT[m[1]];
  const size = await storage.sizeOf(uploadId);
  if (size === null) throw unprocessable(`${label} did not arrive. Please choose it again.`);
  if (size > rule.maxBytes) {
    await storage.delete(uploadId).catch(() => undefined);
    throw unprocessable(`${label} is too large (up to ${Math.round(rule.maxBytes / 1024 / 1024)} MB).`);
  }
  const buffer = await storage.getRaw(uploadId);
  if (!rule.types.includes(type) || !fileMatchesType(buffer, type)) {
    await storage.delete(uploadId).catch(() => undefined);
    throw unprocessable(`${label} is not a real ${type.split('/')[1].toUpperCase()} file.`);
  }
  return { originalname: originalName, mimetype: type, buffer, size: buffer.length, uploadId };
}

/** Removes the incoming copy once the file has been stored (or refused). */
export const discardStaged = (uploadId: string) => storage.delete(uploadId).catch(() => undefined);

/** Product photos: check each uploaded file, store it publicly, return the public addresses. */
export async function finalizeProductImages(vendorId: string, uploads: { uploadId: string; name: string }[]) {
  const out: { url: string | null; key: string; size: number }[] = [];
  for (const u of uploads) {
    const f = await loadStaged('product-image', vendorId, u.uploadId, u.name);
    const stored = await storage.put('public', `product-images/${vendorId}`, u.name || `photo${EXT_BY_TYPE[f.mimetype]}`, f.buffer, f.mimetype);
    await discardStaged(u.uploadId);
    out.push({ url: stored.url, key: stored.key, size: stored.size });
  }
  return out;
}

/** A file read back from the bucket, shaped like a multer file so the existing document code can store it unchanged. */
export const asMulterFile = (f: StagedFile) => ({ fieldname: 'file', originalname: f.originalname, encoding: '7bit', mimetype: f.mimetype, size: f.size, buffer: f.buffer }) as Express.Multer.File;
