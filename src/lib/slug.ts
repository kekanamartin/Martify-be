import crypto from 'node:crypto';

export function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'item';
}

/** Slug with a short random suffix, for user-created records that must stay unique. */
export const uniqueSlug = (input: string) => `${slugify(input).slice(0, 70)}-${crypto.randomBytes(3).toString('hex')}`;
