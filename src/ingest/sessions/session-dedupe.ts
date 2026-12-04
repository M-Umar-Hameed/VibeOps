import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db } from "../../db/client.js";
import { embeddings, sessionCursors } from "../../db/schema.js";
import { getSetting, setSetting } from "../../services/settings.js";
import { sessionKeyOf } from "./session-key.js";

export async function dedupeSessionRows(): Promise<{ groups: number; deleted: number; renamed: number }> {
  const refRows = await db
    .selectDistinct({ ref: embeddings.sourceRef })
    .from(embeddings)
    .where(eq(embeddings.sourceKind, "session"));

  const byKey = new Map<string, string[]>();
  for (const { ref } of refRows) {
    const key = sessionKeyOf(ref);
    const list = byKey.get(key);
    if (list) list.push(ref);
    else byKey.set(key, [ref]);
  }

  let groups = 0;
  let deleted = 0;
  let renamed = 0;

  for (const [key, refs] of byKey) {
    if (refs.length === 1 && refs[0] === key) continue;
    groups++;

    await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: embeddings.id, chunkIndex: embeddings.chunkIndex })
        .from(embeddings)
        .where(and(eq(embeddings.sourceKind, "session"), inArray(embeddings.sourceRef, refs)))
        .orderBy(desc(embeddings.createdAt), desc(embeddings.id));

      const seenChunk = new Set<number>();
      const deleteIds: string[] = [];
      for (const r of rows) {
        if (seenChunk.has(r.chunkIndex)) {
          deleteIds.push(r.id);
        } else {
          seenChunk.add(r.chunkIndex);
        }
      }

      if (deleteIds.length > 0) {
        await tx.delete(embeddings).where(inArray(embeddings.id, deleteIds));
        deleted += deleteIds.length;
      }

      const legacyRefs = refs.filter((r) => r !== key);
      if (legacyRefs.length > 0) {
        const updated = await tx
          .update(embeddings)
          .set({ sourceRef: key })
          .where(and(eq(embeddings.sourceKind, "session"), inArray(embeddings.sourceRef, legacyRefs)))
          .returning({ id: embeddings.id });
        renamed += updated.length;
      }

      const allCursorRefs = legacyRefs.length > 0 ? [...legacyRefs, key] : [key];
      const cursors = await tx
        .select({
          sourceRef: sessionCursors.sourceRef,
          byteOffset: sessionCursors.byteOffset,
          fileSize: sessionCursors.fileSize,
          updatedAt: sessionCursors.updatedAt,
        })
        .from(sessionCursors)
        .where(inArray(sessionCursors.sourceRef, allCursorRefs))
        .orderBy(desc(sessionCursors.updatedAt));

      if (cursors.length > 0) {
        const newest = cursors[0];
        await tx
          .insert(sessionCursors)
          .values({
            sourceRef: key,
            byteOffset: newest.byteOffset,
            fileSize: newest.fileSize,
            updatedAt: newest.updatedAt,
          })
          .onConflictDoUpdate({
            target: sessionCursors.sourceRef,
            set: {
              byteOffset: newest.byteOffset,
              fileSize: newest.fileSize,
              updatedAt: newest.updatedAt,
            },
          });
        if (legacyRefs.length > 0) {
          await tx
            .delete(sessionCursors)
            .where(and(inArray(sessionCursors.sourceRef, legacyRefs), ne(sessionCursors.sourceRef, key)));
        }
      }
    });
  }

  return { groups, deleted, renamed };
}

export async function dedupeSessionRowsOnce(): Promise<void> {
  if (await getSetting("knowledge.sessionDedupe") === "v1") return;
  const r = await dedupeSessionRows();
  console.log("sessions dedupe: " + JSON.stringify(r));
  await setSetting("knowledge.sessionDedupe", "v1");
}
