export const indexSummary = (r: { indexed: number; skipped: number; removed: number; failed?: number }) =>
  `indexed ${r.indexed}, skipped ${r.skipped}, removed ${r.removed}${r.failed ? `, failed ${r.failed} (see the server log)` : ""}`;
