import { sql } from "drizzle-orm";
import type { Db } from "../services/backup.js";

// Embedded PGlite 0.2 overruns its WASM memory when one result passes ~16 MiB:
// that query fails and every later one on the connection returns garbage or
// nothing. Reads that grow with the data go through here a page at a time.
// ponytail: fixed row count per page. The largest live row is ~75 KB, so a page
// stays under ~8 MB; page by bytes if rows ever average over ~160 KB.
export const PAGE = 100;

// fetchPage must use a total ORDER BY. All pages read one repeatable-read snapshot,
// so a write landing between pages cannot shift offsets into a skipped or doubled row.
// pageSize below PAGE for rows that can be large (e.g. comment bodies).
export function pageAll<T>(
  source: Db, fetchPage: (tx: Db, limit: number, offset: number) => Promise<T[]>, pageSize = PAGE,
): Promise<T[]> {
  return source.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read`);
    const rows: T[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const page = await fetchPage(tx as Db, pageSize, offset);
      rows.push(...page);
      if (page.length < pageSize) return rows;
    }
  });
}
