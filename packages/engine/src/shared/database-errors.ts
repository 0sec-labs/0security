/** SQLite wording for a damaged file or index, as raised by either engine (and our own "database is damaged" explanation). */
const CORRUPTION = /SQLITE_CORRUPT|database disk image is malformed|\bmalformed\b.*database|file is not a database|SQLITE_NOTADB|Tree \d+ page \d+|2nd reference to page|\*\*\* in database|row \d+ missing from index|wrong # of entries in index|is damaged\. Usual causes/i;

/** True when an error text says the SQLite file is corrupt. Such a failure is never transient: retrying cannot repair it. */
export function isDatabaseCorruptionText(text: string | undefined): boolean {
  return !!text && CORRUPTION.test(text);
}
