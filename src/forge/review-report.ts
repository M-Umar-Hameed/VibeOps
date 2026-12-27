import { redactSecrets } from "./redact.js";
import type { ReviewReport } from "./review-command.js";

// Apart from review-command.ts, so that the command can print the answer of a server without opening the database.
export function formatReport(r: ReviewReport, json: boolean, clean: (s: string) => string = redactSecrets): string {
  if (json) {
    return JSON.stringify({
      verdict: r.verdict,
      exit: r.exit,
      base: r.base,
      head: r.head,
      findings: r.findings.map((f) => ({ ...f, text: clean(f.text) })),
      ...(r.review ? { review: clean(r.review) } : {}),
      checks: r.checks.map((c) => ({ ...c, tail: clean(c.tail) })),
      model: r.model,
      notes: r.notes.map(clean),
      ...(r.error ? { error: clean(r.error) } : {}),
    }, null, 2);
  }
  const lines: string[] = [];
  // The review itself reads better than its points taken apart; those are in the JSON.
  for (const f of r.findings) if (f.check || !r.review) lines.push(`${f.file}:${f.line}  ${f.severity}  ${f.text}`);
  if (r.review) lines.push(r.review);
  for (const c of r.checks) {
    if (c.code !== 0 || c.timedOut) lines.push(`check:${c.command}  critical  exit ${c.code}${c.timedOut ? " (timed out)" : ""}`);
  }
  for (const n of r.notes) lines.push(n);
  if (r.error) lines.push(`ERROR: ${r.error}`);
  else if (r.verdict) lines.push(`VERDICT: ${r.verdict}`);
  return lines.map(clean).join("\n");
}
