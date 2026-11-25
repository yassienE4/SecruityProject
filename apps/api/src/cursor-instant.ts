/**
 * Whether a cursor's ordering instant is one this server could have written: the
 * canonical ISO form of a real date PostgreSQL also accepts. JavaScript alone is
 * too lenient: it rolls 30 February forward and has a year 0.
 */
export function canonicalInstant(value: string) {
  if (!/^\d{4}-/.test(value) || value.startsWith('0000')) return false;
  const instant = new Date(value);
  return !Number.isNaN(instant.getTime()) && instant.toISOString() === value;
}
