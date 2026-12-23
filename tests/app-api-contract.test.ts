import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { app } from "../src/api/app.js";

// The app's own tests replace the API client, so only this test sees a call to a route that is gone.
const appSrc = path.join(import.meta.dirname, "../app/src");
const CALL = /\b(?:api\.(get|post|patch|put|del)|apiFetch(?:Blob)?)(?:<[^(]*>)?\(\s*(["'`])(\/(?:\$\{(?:[^{}]|\{[^}]*\})*\}|(?!\2).)*)\2(\s*\+)?([^;]{0,60})/g;

function appCalls() {
  return readdirSync(appSrc, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !f.includes(".test."))
    .flatMap((file) => [...readFileSync(path.join(appSrc, file), "utf8").matchAll(CALL)].map((m) => ({
      file,
      method: m[1] ? (m[1] === "del" ? "DELETE" : m[1].toUpperCase()) : /method:\s*"(\w+)"/.exec(m[5])?.[1] ?? "GET",
      path: m[3].replace(/\$\{(?:[^{}]|\{[^}]*\})*\}/g, "*").replace(/\?.*$/, ""),
      joined: !!m[4],
    })));
}

function matches(call: { path: string; joined: boolean }, route: string): boolean {
  const have = call.path.split("/");
  const want = route.split("/");
  if (call.joined ? have.length > want.length : have.length !== want.length) return false;
  return have.every((s, i) => want[i][0] === ":" || s === want[i]
    || (call.joined && i === have.length - 1 && s === "")
    || (s.endsWith("*") && want[i].startsWith(s.slice(0, -1)) && s !== "*"));
}

it("every API call of the app has a route on the server", () => {
  const calls = appCalls();
  expect(calls.length).toBeGreaterThan(150);
  const missing = calls.filter((c) => !app.routes.some((r) => r.method === c.method && !r.path.includes("*") && matches(c, r.path)));
  expect(missing).toEqual([]);
});
