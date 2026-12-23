import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { redactSecrets, findSecrets, registerEnvSecrets } from "../src/forge/redact.js";
import { db } from "../src/db/client.js";
import { embeddings } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { saveNote } from "../src/services/notes.js";
import type { Embedder } from "../src/knowledge/embedder.js";

describe("redactSecrets", () => {
  it("redacts common key shapes", () => {
    expect(redactSecrets("key sk-abcdefghij0123456789 ok")).toBe("key [redacted] ok");
    expect(redactSecrets("voyage pa-AbCd_efgh-ij0123456789")).toBe("voyage [redacted]");
    expect(redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.x.y")).toBe(
      "Authorization: [redacted]",
    );
    expect(redactSecrets('{"apiKey":"supersecretvalue123"}')).toBe('{"apiKey":"[redacted]"}');
  });
  it("leaves ordinary text alone", () => {
    const s = "git diff --stat shows 3 files, task passed";
    expect(redactSecrets(s)).toBe(s);
  });
});

describe("findSecrets", () => {
  it("returns redacted previews for each pattern hit", () => {
    const sk = "sk-" + "a".repeat(30);
    const pa = "pa-" + "b".repeat(30);
    const bearer = "Bearer " + "c".repeat(30);
    expect(findSecrets(sk).length).toBe(1);
    expect(findSecrets(pa).length).toBe(1);
    expect(findSecrets(bearer).length).toBe(1);
    // key-field pattern
    expect(findSecrets('{"apiKey":"supersecret1234567890"}').length).toBe(1);
  });
  it("preview never contains the full secret", () => {
    const secret = "sk-" + "x".repeat(50);
    const hits = findSecrets(secret);
    expect(hits[0].length).toBeLessThan(secret.length);
    expect(hits[0].endsWith("…")).toBe(true);
    expect(hits[0]).not.toContain(secret);
  });
  it("returns empty for clean text", () => {
    expect(findSecrets("no secrets here")).toEqual([]);
  });
});

describe("registerEnvSecrets", () => {
  it("redacts values of matching env var names and ignores short/non-secret values", () => {
    registerEnvSecrets({ DEMO_SHOP_PASSWORD: "hunter2-demo", API_KEY: "k3y-value", PLAIN: "visible-value", SHORT_TOKEN: "abc" });
    expect(redactSecrets("pw hunter2-demo k3y-value visible-value abc")).toBe("pw [redacted] [redacted] visible-value abc");
  });

  it("handles undefined without throwing", () => {
    expect(() => registerEnvSecrets(undefined)).not.toThrow();
  });

  it("moves re-registered value to newest slot so it survives 300 further registrations", () => {
    registerEnvSecrets({ INITIAL_TOKEN: "kept-token" });
    for (let i = 0; i < 100; i++) registerEnvSecrets({ [`PRE_${i}_TOKEN`]: "tok-" + i });
    registerEnvSecrets({ RE_TOKEN: "kept-token" });
    for (let i = 100; i < 300; i++) registerEnvSecrets({ [`POST_${i}_TOKEN`]: "tok-" + i });
    expect(redactSecrets("kept-token")).toBe("[redacted]");
    expect(redactSecrets("tok-0")).toBe("tok-0");
  });
});

// Synthetic tokens are built by concatenation so this file holds no literal key.
const GH = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const PEM_BODY = "MIIEpAIBAAKCAQEA0synth";
const JWT = "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "." + "dBjftJeZ4CVP-mB92K27uhbUJU1p1r";
const VENDOR_KEYS: Array<[string, string, string]> = [
  ["github ghp_", "ghp_" + GH, "ghp_" + GH],
  ["github gho_", "gho_" + GH, "gho_" + GH],
  ["github ghs_", "ghs_" + GH, "ghs_" + GH],
  ["github ghu_", "ghu_" + GH, "ghu_" + GH],
  ["github pat", "github_pat_" + "11ABCDEFG0_a1B2c3D4e5F6", "github_pat_" + "11ABCDEFG0_a1B2c3D4e5F6"],
  ["gitlab glpat-", "glpat-" + "abcdefghij0123456789", "glpat-" + "abcdefghij0123456789"],
  ["aws AKIA", "AKIA" + "IOSFODNN7EXAMPLE", "AKIA" + "IOSFODNN7EXAMPLE"],
  ["aws ASIA", "ASIA" + "IOSFODNN7EXAMPLE", "ASIA" + "IOSFODNN7EXAMPLE"],
  ["google AIza", "AIza" + "SyD9tSrke72PouQMnMXa7eUvt0eF0a1b2c3d4", "AIza" + "SyD9tSrke72PouQMnMXa7eUvt0eF0a1b2c3d4"],
  ["slack xoxb-", "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx", "xoxb-" + "123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx"],
  ["slack xoxp-", "xoxp-" + "1234567890-abcdefghij", "xoxp-" + "1234567890-abcdefghij"],
  ["slack xapp-", "xapp-" + "1-A0B1C2D3E4-1234567890123-abcdef0123456789", "xapp-" + "1-A0B1C2D3E4-1234567890123-abcdef0123456789"],
  ["stripe sk_live_", "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc", "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc"],
  ["stripe rk_live_", "rk_live_" + "4eC39HqLyjWDarjtT1zdp7dc", "rk_live_" + "4eC39HqLyjWDarjtT1zdp7dc"],
  ["stripe whsec_", "whsec_" + "abcdefghijklmnop1234", "whsec_" + "abcdefghijklmnop1234"],
  ["npm", "npm_" + "Ab3Cd5Ef7Gh9Jk1Lm3Np5Qr7St9Uv1Wx3YzQ", "npm_" + "Ab3Cd5Ef7Gh9Jk1Lm3Np5Qr7St9Uv1Wx3YzQ"],
  ["huggingface", "hf_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123", "hf_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123"],
  ["jwt", JWT, JWT],
  ["pem private key", "-----BEGIN " + "RSA PRIVATE KEY-----\n" + PEM_BODY + "\n-----END " + "RSA PRIVATE KEY-----", PEM_BODY],
  ["url password", "postgres://user:" + "hunter2pass" + "@db.example.com:5432/app", "hunter2pass"],
  ["DB_PASSWORD=", "DB_PASSWORD=" + "hunter2hunter2", "hunter2hunter2"],
  ["API_KEY=", "API_KEY=" + "k8Hn2vQ4xL9s", "k8Hn2vQ4xL9s"],
  ["X_TOKEN=", "X_TOKEN=" + "k8Hn2vQ4xL9s", "k8Hn2vQ4xL9s"],
  ["Y_SECRET=", "Y_SECRET=" + "k8Hn2vQ4xL9s", "k8Hn2vQ4xL9s"],
  ["slack xoxa-", "xoxa-" + "1234567890-abcdefghij", "xoxa-" + "1234567890-abcdefghij"],
  ["slack xoxs-", "xoxs-" + "1234567890-abcdefghij", "xoxs-" + "1234567890-abcdefghij"],
  ["stripe sk_test_", "sk_test_" + "4eC39HqLyjWDarjtT1zdp7dc", "sk_test_" + "4eC39HqLyjWDarjtT1zdp7dc"],
  ["redis url, no user", "redis://:" + "hunter2pass" + "@cache.example.com:6379/0", "hunter2pass"],
  ["DB_PASSWORD dotted value", "DB_PASSWORD=" + "hunter2.hunter2", "hunter2.hunter2"],
  ["yaml password", "password: " + "hunter2hunter2", "hunter2hunter2"],
  ["lower db_password", "db_password=" + "hunter2hunter2", "hunter2hunter2"],
  ["bare PASSWORD", "PASSWORD=" + "hunter2hunter2", "hunter2hunter2"],
  ["json password", '{"password":"' + "hunter2hunter2" + '"}', "hunter2hunter2"],
];
// Tracked files that the master patterns (sk-, pa-, Bearer, KEY_FIELD) already hit. Filled from the measured run.
const KNOWN = new Set<string>([
  "docs/superpowers/plans/2026-07-14-agent-forge.md",
  "docs/superpowers/specs/2026-07-11-standalone-v1-pglite-bootstrap-design.md",
  "docs/superpowers/specs/2026-07-13-agent-relay-design.md",
  "docs/superpowers/specs/2026-07-14-agent-forge-design.md",
]);
const BINARY = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|eot|pdf|zip|gz|tgz|wasm|sqlite|db)$/i;

describe("vendor key formats", () => {
  it("redacts common vendor key formats", () => {
    for (const [label, token, secret] of VENDOR_KEYS) {
      const out = redactSecrets(token);
      expect(out, label).not.toContain(secret);
      expect(out, label).toContain("[redacted]");
      expect(findSecrets(token).length, label).toBeGreaterThanOrEqual(1);
    }
  });

  it("url redaction keeps scheme, user and host", () => {
    expect(redactSecrets("postgres://user:" + "hunter2pass" + "@db.example.com:5432/app"))
      .toBe("postgres://user:[redacted]@db.example.com:5432/app");
  });

  it("does not flag env references and placeholders", () => {
    const clean = [
      "process.env.API_KEY",
      "API_KEY=${API_KEY}",
      "API_KEY=$API_KEY",
      "API_KEY=your-key-here",
      "TOKEN=<token>",
      "API_KEY=",
      "API_KEY=short",
      "0123456789abcdef0123456789abcdef01234567",
      "0123456789abcdef0123456789abcdef",
      "https://user@host",
      "http://example.com:8080/x",
      "PASSWORD=process.env.PW",
      "postgres://tickets:tickets@localhost:5433/tickets",
      'STORAGE_KEY = "vibeops-theme-v2"',
      "const PRIMARY_KEY = tickets_id_pkey_1",
      'T_TOKEN = "test-token"',
      "APP_KEY = getKey(1)",
      "MAX_TOKEN = 40960000",
    ];
    for (const s of clean) {
      expect(redactSecrets(s), s).toBe(s);
      expect(findSecrets(s), s).toEqual([]);
    }
  });

  it("a note is redacted before it reaches the embedder", async () => {
    const seen: string[][] = [];
    const recorder: Embedder = {
      model: "recording", dim: 1024,
      embed: async (texts: string[]) => { seen.push(texts); return texts.map(() => new Array(1024).fill(0)); },
    };
    const { actor } = await createActor({ name: "redact-" + Date.now() + "-" + Math.random().toString(36).slice(2), kind: "human" });
    const token = "ghp_" + GH;
    const note = await saveNote(actor.id, { scope: "global", body: "deploy used " + token + " today" }, recorder);

    const sent = seen.flat().join("\n");
    expect(sent).not.toContain(token);
    expect(sent).toContain("[redacted]");

    const rows = await db.select({ content: embeddings.content }).from(embeddings)
      .where(and(eq(embeddings.sourceKind, "note"), eq(embeddings.sourceRef, note.id)));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((r) => r.content).join("\n")).not.toContain(token);
  });

  it("tracked files of this repo hold no false positives", () => {
    const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
    const scanned = files.filter((f) => !BINARY.test(f) && !f.startsWith("tests/") && !KNOWN.has(f)
      && (f.startsWith("src/") || f.startsWith("scripts/") || f.startsWith("docs/") || !f.includes("/")));
    const hits: string[] = [];
    for (const f of scanned) {
      const found = findSecrets(readFileSync(f, "utf8"));
      if (found.length) hits.push(`${f}: ${found.join(" | ")}`);
    }
    expect(hits).toEqual([]);
  });

  it("long lines stay fast", () => {
    const t0 = Date.now();
    redactSecrets("A_KEY=".repeat(40000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
