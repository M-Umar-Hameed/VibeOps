import { expect, test } from "vitest";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";

test("settings writes reject malformed bodies with 400 instead of 500", async () => {
  const { apiKey } = await createActor({ name: `settings-val-${Date.now()}`, kind: "human", role: "admin" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const [proj] = await db.insert(projects).values({ key: `sv-${Date.now()}`, name: "SV" }).returning();
  const key = `qa.validation.${Date.now()}`;
  for (const body of ["garbage", "{}", JSON.stringify({ value: null }), JSON.stringify({ value: { a: 1 } }), JSON.stringify({ value: "a".repeat(100_001) })]) {
    const g = await app.request(`/settings/${key}`, { method: "PATCH", headers: h, body });
    expect(g.status, `PATCH ${body.slice(0, 30)}`).toBe(400);
    const p = await app.request(`/projects/${proj.id}/settings/github.repo`, { method: "PUT", headers: h, body });
    expect(p.status, `PUT ${body.slice(0, 30)}`).toBe(400);
  }
  const ok = await app.request(`/settings/${key}`, { method: "PATCH", headers: h, body: JSON.stringify({ value: "v" }) });
  expect(ok.status).toBe(200);
  expect(await (await app.request(`/settings/${key}`, { headers: h })).json()).toEqual({ value: "v" });
});
