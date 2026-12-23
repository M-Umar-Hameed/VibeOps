import { parseVerdict } from "../relay/prompts.js";

// S6: past DIFF_PROMPT_CAP the reviewer can no longer see the whole diff. Rather
// than stat+truncate (which hides real source changes), split the diff into
// per-directory groups and review each separately, carrying the whole-diff stat
// into every chunk so the reviewer knows what it is NOT seeing.

export type ReviewChunk = { group: string; payload: string };
export type ReviewPlan = { chunks: ReviewChunk[]; notReviewed: string[] };

// Each chunk is one full reviewer agent call, run sequentially, so cost grows
// linearly with the chunk count. This bounds the extra calls. A chosen limit,
// not a measured one: high enough that only a diff of about 800,000 characters
// or one over 20 directories leaves files without a review.
export const MAX_REVIEW_CHUNKS = 20;

// Room kept for a " (part i/n)" label suffix (i, n up to 999).
const PART_TAG_RESERVE = " (part 999/999)".length;

// Directory group for a file path: the first two segments of its DIRECTORY
// (path minus filename). Top-level files group under "(root)".
//   src/forge/runs.ts   -> "src/forge"
//   app/src/routes/x.ts -> "app/src"
//   tests/foo.test.ts   -> "tests"
//   README.md           -> "(root)"
function groupKey(path: string): string {
  const dir = path.split("/").slice(0, -1);
  return dir.length ? dir.slice(0, 2).join("/") : "(root)";
}

// Split a unified diff into per-file blocks keyed by the a/<path> header.
function splitFiles(diff: string): { path: string; text: string }[] {
  return diff
    .split(/(?=^diff --git )/m)
    .filter((s) => s.startsWith("diff --git "))
    .map((text) => {
      const m = text.match(/^diff --git a\/(.+?) b\//);
      return { path: m ? m[1] : "", text };
    });
}

const preamble = (label: string, stat: string, notReviewedLine: string): string =>
  `[review chunk ${label} -- the whole-diff stat is below; you see only part of the diff; a marker line names anything cut]\n${stat}\n\n${notReviewedLine}`;

const notReviewedLine = (paths: string[], max: number): string =>
  `[NOT REVIEWED: ${paths.length} files beyond the ${max}-chunk review limit: ${paths.join(", ")}]\n`;

const truncMarker = (path: string, missing: number): string =>
  `\n[FORGE TRUNCATED: ${path} -- ${missing} characters missing; read the full file in the checkout (git diff / the file itself)]\n`;

export const notReviewedNote = (paths: string[]): string =>
  `[FORGE: NOT REVIEWED -- these files were beyond the review chunk limit and no reviewer saw them: ${paths.join(", ")}]`;

type Packed = { group: string; body: string; paths: string[] };

// Pack each directory group's files into chunks at file borders. A file that
// alone exceeds the room is cut, and its chunk ends with a truncation marker.
// `reserve` is space kept free for the not-reviewed line.
function packGroups(files: { path: string; text: string }[], stat: string, cap: number, reserve: number): Packed[] {
  const groups = new Map<string, { path: string; text: string }[]>();
  for (const f of files) {
    const k = groupKey(f.path);
    const list = groups.get(k) ?? [];
    list.push(f);
    groups.set(k, list);
  }
  const out: Packed[] = [];
  for (const [group, fs] of groups) {
    const room = cap - preamble(group, stat, "").length - PART_TAG_RESERVE - reserve;
    let cur: Packed | undefined;
    for (const f of fs) {
      if (f.text.length > room) {
        const kept = Math.max(0, room - truncMarker(f.path, f.text.length).length);
        cur = undefined;
        out.push({ group, body: f.text.slice(0, kept) + truncMarker(f.path, f.text.length - kept), paths: [f.path] });
        continue;
      }
      if (cur && cur.body.length + f.text.length > room) cur = undefined;
      if (!cur) {
        cur = { group, body: "", paths: [] };
        out.push(cur);
      }
      cur.body += f.text;
      cur.paths.push(f.path);
    }
  }
  return out;
}

// One chunk when the diff fits under the cap (identical to the pre-S6 payload:
// the elided diff verbatim). Over the cap, directory groups are packed into
// chunks at file borders, each stamped with the whole-diff stat. Chunks past
// `maxChunks` are dropped and their files listed in `notReviewed`.
export function planReviewChunks(elidedDiff: string, stat: string, cap: number, maxChunks = MAX_REVIEW_CHUNKS): ReviewPlan {
  if (elidedDiff.length <= cap) return { chunks: [{ group: "", payload: elidedDiff }], notReviewed: [] };

  const files = splitFiles(elidedDiff);
  let packed = packGroups(files, stat, cap, 0);
  if (packed.length > maxChunks) {
    // Reserve the longest possible not-reviewed line (all paths) before repacking.
    packed = packGroups(files, stat, cap, notReviewedLine(files.map((f) => f.path), maxChunks).length);
  }

  const notReviewed = packed.slice(maxChunks).flatMap((c) => c.paths);
  const nr = notReviewed.length ? notReviewedLine(notReviewed, maxChunks) : "";
  const seen = new Map<string, number>();
  const chunks = packed.slice(0, maxChunks).map((c) => {
    const n = packed.filter((p) => p.group === c.group).length;
    if (n === 1) return { group: c.group, payload: preamble(c.group, stat, nr) + c.body };
    const i = (seen.get(c.group) ?? 0) + 1;
    seen.set(c.group, i);
    const label = `${c.group} (part ${i}/${n})`;
    return { group: label, payload: preamble(label, stat, nr) + c.body };
  });
  return { chunks, notReviewed };
}

export function chunkReviewDiff(elidedDiff: string, stat: string, cap: number): ReviewChunk[] {
  return planReviewChunks(elidedDiff, stat, cap).chunks;
}

// FAIL if ANY chunk fails. Concatenate the per-chunk reports under a header
// naming each group; single-chunk runs keep the reviewer's raw output verbatim.
// Not-reviewed files are noted just before the final VERDICT line.
export function mergeReviewVerdicts(chunks: ReviewChunk[], rawOutputs: string[], notReviewed: string[] = []): { pass: boolean; raw: string } {
  const verdicts = rawOutputs.map(parseVerdict);
  const pass = verdicts.length > 0 && verdicts.every((v) => v.pass); // no review at all is never a pass
  const raw =
    chunks.length === 1
      ? verdicts[0].raw
      : chunks.map((c, i) => `=== review chunk: ${c.group} ===\n${verdicts[i].raw}`).join("\n\n") +
        `\n\nVERDICT: ${pass ? "PASS" : "FAIL"}`;
  if (!notReviewed.length) return { pass, raw };
  const note = notReviewedNote(notReviewed);
  const verdictLine = [...raw.matchAll(/^\s*VERDICT:.*$/gim)].at(-1);
  if (!verdictLine) return { pass, raw: `${raw}\n\n${note}` };
  const at = verdictLine.index ?? raw.length;
  return { pass, raw: `${raw.slice(0, at)}${note}\n\n${raw.slice(at)}` };
}
