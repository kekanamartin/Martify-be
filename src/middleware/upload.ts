import multer from 'multer';
import { unprocessable } from '../lib/errors';

const DOC_TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** Files are held in memory and handed to the storage driver (never written by multer). */
export const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 8 },
  fileFilter: (_req, file, cb) => (DOC_TYPES.includes(file.mimetype) ? cb(null, true) : cb(unprocessable('Documents must be PDF, JPG or PNG files.'))),
});

export const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 8 },
  fileFilter: (_req, file, cb) => (IMAGE_TYPES.includes(file.mimetype) ? cb(null, true) : cb(unprocessable('Use JPG, PNG or WebP images up to 5 MB.'))),
});

/** What the first bytes of a real file look like. A file whose bytes do not match its claimed type is refused. */
const SIGNATURES: Record<string, (b: Buffer) => boolean> = {
  'application/pdf': (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
export function fileMatchesType(buffer: Buffer, mimeType: string): boolean {
  const check = SIGNATURES[mimeType];
  return Boolean(check && buffer.length > 12 && check(buffer));
}
/** Runs right after multer: every uploaded file must really be what it says it is. */
export const verifyUploadedFiles: import('express').RequestHandler = (req, _res, next) => {
  const files: Express.Multer.File[] = Array.isArray(req.files) ? req.files : req.files ? Object.values(req.files).flat() : req.file ? [req.file] : [];
  for (const f of files) if (!fileMatchesType(f.buffer, f.mimetype)) return next(unprocessable(`"${f.originalname.slice(0, 80)}" is not a real ${f.mimetype.split('/')[1].toUpperCase()} file.`));
  next();
};
