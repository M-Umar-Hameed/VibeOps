import { fenceUntrusted } from "../relay/prompts.js";
import { humanizeBrowserError } from "./refusal.js";

type SnapshotNodeLike = {
  ref?: string;
  role?: string;
  name?: string;
  value?: string;
  state?: string[];
  anchor?: string;
  rect?: { x: number; y: number; w: number; h: number } | null;
};

type SnapshotLike = {
  origin?: string;
  nodes?: SnapshotNodeLike[];
  viewport?: { dpr: number; scrollX: number; scrollY: number; viewportW: number; viewportH: number };
};

// Longest name or value of one element: a clickable card can hold a whole article.
const CUT = 200;

const quoted = (text: string, max: number) => JSON.stringify(text.slice(0, max)) + (text.length > max ? ` (${max} of ${text.length} characters)` : "");

// The middle of the part that the window shows, of the whole when it shows none.
function middle(from: number, size: number, start = from, length = size): number {
  const a = Math.max(from, start), b = Math.min(from + size, start + length);
  return Math.round(b > a ? (a + b) / 2 : from + size / 2);
}

export function snapshotText(snapshot: unknown, max = 12_000): string {
  if (!snapshot || typeof snapshot !== "object") return "";
  const s = snapshot as SnapshotLike;
  const origin = typeof s.origin === "string" ? s.origin : "";
  const nodes = Array.isArray(s.nodes) ? s.nodes : [];
  const v = s.viewport;
  // For clickAt after a look at a screenshot: its pixels / scale + scroll = page pixels.
  const header = `page ${origin}${v ? ` view ${v.viewportW}x${v.viewportH} scroll ${Math.round(v.scrollX)},${Math.round(v.scrollY)} scale ${v.dpr}` : ""}`;
  if (header.length > max) return "";

  const out = [header];
  let len = header.length;
  let lastAnchor = "";

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] ?? {};
    const parts = [node.ref ?? "", node.role ?? "", JSON.stringify((node.name ?? "").slice(0, CUT))];
    if (typeof node.value === "string" && node.value.length > 0) {
      parts.push(`=${quoted(node.value, CUT)}`);
    }
    if (Array.isArray(node.state) && node.state.length > 0) {
      parts.push(`[${node.state.join(", ")}]`);
    }
    if (node.rect) parts.push(`@${middle(node.rect.x, node.rect.w, v?.scrollX, v?.viewportW)},${middle(node.rect.y, node.rect.h, v?.scrollY, v?.viewportH)}`);
    // Text of the page: on one line, or it could look like further elements.
    const anchor = typeof node.anchor === "string" ? node.anchor.replace(/\s+/g, " ").slice(0, CUT) : "";
    const nodeLines = anchor !== lastAnchor ? [`in ${anchor || "no section"}:`, parts.join(" ")] : [parts.join(" ")];
    const block = nodeLines.join("\n");
    const remaining = nodes.length - (i + 1);
    const footerIfStopped = remaining > 0 ? `\n${remaining} more elements are not shown` : "";

    if (len + 1 + block.length + footerIfStopped.length > max) {
      out.push(`${nodes.length - i} more elements are not shown`);
      break;
    }

    out.push(...nodeLines);
    len += 1 + block.length;
    lastAnchor = anchor;
  }

  return out.join("\n");
}

const askedLines = (asked: unknown) => (Array.isArray(asked) ? asked.map((q) => `the page asked: ${q}`) : []);

// What a read step gave, behind the questions of the page.
export function withAsked(result: { asked?: unknown }, value: string): string {
  return [...askedLines(result.asked), value].join("\n");
}

// A question is text of the page: it stays inside the fence, also when a step failed.
export function refusalText(result: { asked?: unknown }, step?: { error?: string; code?: string }): string {
  const asked = askedLines(result.asked);
  return `browser refused: ${humanizeBrowserError(step?.error, step?.code)}` + (asked.length ? `\n${fenceUntrusted("web", asked.join("\n"))}` : "");
}

// What the steps gave (what was clicked, the id of a new tab, a text that was read), the questions of the page, then the page.
export function formatActSnapshot(result: { results: Array<{ ok: boolean; on?: unknown; value?: unknown }>; snapshot: unknown; asked?: unknown }, steps: Array<{ verb: string; ref?: unknown }>): string {
  const gave = result.results.flatMap((r, i) => {
    if (!r.ok) return [];
    if (typeof r.on === "string" && r.on.length > 0) return [`clicked ${r.on}`];
    if (typeof r.value !== "string" || r.value.startsWith("data:image")) return [];
    const { verb, ref } = steps[i];
    return [`${verb === "newTab" ? "newTab tabId" : verb}${typeof ref === "string" ? ` ${ref}` : ""} ${quoted(r.value, 4000)}`];
  });
  const snap = result.snapshot != null ? snapshotText(result.snapshot) : "";
  return [...gave, ...askedLines(result.asked), ...(snap ? [snap] : [])].join("\n");
}
