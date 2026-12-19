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
