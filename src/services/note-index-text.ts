// What the embedding index sees. A decision's rationale must be searchable
// ("why did we pick X"), a rule's is not a thing. Used by saveNote and the
// re-index sweep so both paths embed the same text. The title goes first, unless the body begins with it.
export function noteIndexText(n: { title?: string | null; body: string; kind: string; rationale: string | null }): string {
  const text = n.kind === "decision" && n.rationale ? `${n.body}\nRationale: ${n.rationale}` : n.body;
  return n.title && !n.body.startsWith(n.title) ? `${n.title}\n${text}` : text;
}
