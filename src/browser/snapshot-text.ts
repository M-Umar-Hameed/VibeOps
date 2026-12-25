type SnapshotNodeLike = {
  ref?: string;
  role?: string;
  name?: string;
  value?: string;
  state?: string[];
  anchor?: string;
};

type SnapshotLike = {
  origin?: string;
  nodes?: SnapshotNodeLike[];
};

// Longest name or value of one element: a clickable card can hold a whole article.
const CUT = 200;

export function snapshotText(snapshot: unknown, max = 12_000): string {
  if (!snapshot || typeof snapshot !== "object") return "";
  const s = snapshot as SnapshotLike;
  const origin = typeof s.origin === "string" ? s.origin : "";
  const nodes = Array.isArray(s.nodes) ? s.nodes : [];
  const header = `page ${origin}`;
  if (header.length > max) return "";

  const out = [header];
  let len = header.length;
  let lastAnchor = "";

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] ?? {};
    const parts = [node.ref ?? "", node.role ?? "", JSON.stringify((node.name ?? "").slice(0, CUT))];
    if (typeof node.value === "string" && node.value.length > 0) {
      parts.push(`=${JSON.stringify(node.value.slice(0, CUT))}`);
    }
    if (Array.isArray(node.state) && node.state.length > 0) {
      parts.push(`[${node.state.join(", ")}]`);
    }
    const anchor = typeof node.anchor === "string" ? node.anchor : "";
    const nodeLines = anchor !== lastAnchor && anchor !== "" ? [`in ${anchor}:`, parts.join(" ")] : [parts.join(" ")];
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

export function formatActSnapshot(result: { results: Array<{ ok: boolean; on?: unknown }>; snapshot: unknown }): string {
  const clicked = result.results
    .filter((r) => r.ok && typeof r.on === "string" && r.on.length > 0)
    .map((r) => `clicked ${r.on}`);
  const snap = result.snapshot != null ? snapshotText(result.snapshot) : "";
  return [...clicked, ...(snap ? [snap] : [])].join("\n");
}
