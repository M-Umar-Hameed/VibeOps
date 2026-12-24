// When somebody last did something, so that work which blocks every request can wait for a quiet time.
// The app reads other routes in the background, so of the reads only these count.
const WORK_READS = ["/knowledge", "/recall", "/prime"];

let last = Date.now();

export function noteWork(method: string, path: string): void {
  if (method === "OPTIONS" || (method === "GET" && !WORK_READS.includes(path))) return;
  last = Date.now();
}

export function idleMs(): number {
  return Date.now() - last;
}
