// What an agent says last (verdict, report, files) matters as much as how it starts: cut the middle.
export function endsCollector(cap: number) {
  const half = Math.floor(cap / 2);
  let head = "";
  let tail = "";
  let dropped = 0;
  return {
    push(s: string): void {
      const room = half - head.length;
      head += s.slice(0, room);
      tail += s.slice(room);
      if (tail.length > cap) {
        dropped += tail.length - half;
        tail = tail.slice(-half);
      }
    },
    get size(): number {
      return head.length + tail.length;
    },
    get text(): string {
      if (!dropped && head.length + tail.length <= cap) return head + tail;
      return `${head}\n[forge: ${dropped + tail.length - half} characters left out]\n${tail.slice(-half)}`;
    },
  };
}

export function keepEnds(text: string, cap: number): string {
  const out = endsCollector(cap);
  out.push(text);
  return out.text;
}
