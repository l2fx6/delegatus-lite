/*
 * Ticket keys as people write them in commit subjects and branch names:
 * "TSK-12", "TSK 12", "TSK-10,12". Candidates only: the tracker asks the
 * ticket system whether each one exists before it logs a minute, so "UTF-8"
 * or "SHA-256" fall away there.
 */

const KEY = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]{1,9})[ -]?(\d{1,6}(?:,\s?\d{1,6})*)(?![A-Za-z0-9])/g;

export function validTicketKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(value);
}

export function ticketCandidates(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(KEY)) {
    for (const number of match[2].split(",")) {
      const key = `${match[1]}-${Number(number.trim())}`;
      if (!found.includes(key)) found.push(key);
    }
  }
  return found;
}

/** The project prefix of a key: "TSK" for "TSK-12". */
export function ticketPrefix(key: string): string {
  return key.slice(0, key.lastIndexOf("-"));
}
