/** Website money format: R199.00 and R1 314.65 (space as thousands separator, dot for cents). Locale independent. */
export function formatRand(value: unknown): string {
  const n = Number(value ?? 0);
  const neg = n < 0;
  const [whole, cents] = Math.abs(n).toFixed(2).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '-' : ''}R${grouped}.${cents}`;
}
