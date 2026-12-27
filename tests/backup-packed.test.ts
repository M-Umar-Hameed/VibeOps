import { expect, test, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { actors, comments, projects, tickets } from "../src/db/schema.js";
import { countDump, pruneBackups, readExport, writeBackup } from "../src/services/backup.js";
import { freshDb } from "./helpers/fresh-db.js";

const dir = () => mkdtempSync(join(tmpdir(), "vibeops-packed-"));
const NOW = "2026-11-29T01-00-00-000Z";

async function seeded() {
  const src = await freshDb();
  const [proj] = await src.d.insert(projects).values({ key: "inbox", name: "Inbox" }).returning();
  const [owner] = await src.d.insert(actors).values({ name: "owner", kind: "human", role: "admin", apiKeyHash: randomUUID() }).returning();
  const [t] = await src.d.insert(tickets).values({ projectId: proj.id, title: "t1" }).returning();
  await src.d.insert(comments).values({ ticketId: t.id, authorId: owner.id, body: "c1" });
  return src;
}

test("a backup is packed and can be restored", async () => {
  const src = await seeded();
  const out = dir();
  const r = await writeBackup(NOW, src.d, out);
  expect(r.path.endsWith(".json.gz")).toBe(true);
  expect(readFileSync(r.path).subarray(0, 2).toString("hex")).toBe("1f8b");
  expect(readExport(r.path)).toMatchObject({ tickets: [{ title: "t1" }] });
  expect(countDump(readExport(r.path))).toEqual(r.counts);
  expect(readdirSync(out).some((f) => f.endsWith(".tmp"))).toBe(false);
  rmSync(out, { recursive: true, force: true });
  await src.client.close();
});

test("an old unpacked backup is still read", () => {
  const out = dir();
  const path = join(out, "export-2026-11-21T01-00-00-000Z.json");
  writeFileSync(path, JSON.stringify({ tickets: [{ id: 1 }], notes: [], comments: [] }));
  expect(readExport(path).tickets).toHaveLength(1);
  rmSync(out, { recursive: true, force: true });
});

test("both kinds count for the clean-up", () => {
  const out = dir();
  const names = [
    "export-2026-11-21T01-00-00-000Z.json.gz", "export-2026-11-21T09-00-00-000Z.json",
    "export-2026-11-22T01-00-00-000Z.json", "export-2026-11-22T09-00-00-000Z.json.gz",
  ];
  for (const f of names) writeFileSync(join(out, f), "{}");
  pruneBackups(out, { recent: 1, days: 2, weeks: 0 }, Date.parse("2026-11-22T12:00:00.000Z"));
  expect(readdirSync(out).sort()).toEqual([names[1], names[3]]);
  rmSync(out, { recursive: true, force: true });
});

test("a packed file that is smaller in content than half of the earlier one still stops the clean-up", async () => {
  const src = await seeded();
  const out = dir();
  const earlier = "export-2026-11-21T01-00-00-000Z.json.gz";
  writeFileSync(join(out, earlier), gzipSync(JSON.stringify({ tickets: [1, 2, 3, 4], notes: [], comments: [1, 2, 3, 4] })));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await writeBackup(NOW, src.d, out, { recent: 1, days: 0, weeks: 0 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(existsSync(join(out, earlier))).toBe(true);
  warn.mockRestore();
  rmSync(out, { recursive: true, force: true });
  await src.client.close();
});
