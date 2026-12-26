import { beforeAll, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, chmodSync, copyFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadRelayConfig, validateRelayConfig } from "../src/relay/config.js";
import { laneKind, pickAccount, accountEnv } from "../src/relay/accounts.js";
import { buildLocalBaseEnv, runAgent } from "../src/relay/invoke.js";
import type { RelayAgent } from "../src/relay/config.js";

describe("relay-accounts", () => {
  let workdir: string;
  let acctRoot: string;
  let bin: string;

  beforeAll(() => {
    workdir = mkdtempSync(join(tmpdir(), "acct-wd-"));
    acctRoot = mkdtempSync(join(tmpdir(), "acct-dirs-"));
    const binRoot = mkdtempSync(join(tmpdir(), "acct-bin-"));
    bin = join(binRoot, process.platform === "win32" ? "codex.exe" : "codex");
    copyFileSync(process.execPath, bin);
    chmodSync(bin, 0o755);
  });

  describe("validation", () => {
    test("valid claude lane with 2 accounts passes", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "Account A", configDir: join(acctRoot, "a"), priority: 1 },
          { id: "b", label: "Account B", configDir: join(acctRoot, "b"), priority: 2 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).not.toThrow();
    });

    test("duplicate id throws", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: join(acctRoot, "a"), priority: 1 },
          { id: "a", label: "B", configDir: join(acctRoot, "b"), priority: 2 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/used twice/);
    });

    test("empty configDir throws", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: "  ", priority: 1 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/non-empty configDir/);
    });

    test("non-integer priority throws", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: join(acctRoot, "a"), priority: 1.5 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/priority must be an integer/);
    });

    test("unsupported lane kind throws", () => {
      const agent = {
        cmd: ["kimi", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: join(acctRoot, "a"), priority: 1 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/not supported for this lane kind/);
    });

    test("http lane with accounts throws", () => {
      const agent = {
        type: "http" as const,
        baseUrl: "https://example.com",
        keySetting: "test",
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: join(acctRoot, "a"), priority: 1 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/not supported/);
    });

    test("configDir inside workdir throws", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: join(workdir, "acct"), priority: 1 },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/outside the workdir/);
    });

    test("invalid disabled type throws", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [
          { id: "a", label: "A", configDir: join(acctRoot, "a"), priority: 1, disabled: "yes" as unknown as boolean },
        ],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/disabled must be a boolean/);
    });

    test("empty accounts array throws", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        accounts: [],
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).toThrow(/non-empty array/);
    });

    test("hand-made lane with env CLAUDE_CONFIG_DIR passes", () => {
      const agent = {
        cmd: ["claude", "-p", "{prompt}"],
        roles: ["plan"],
        env: { CLAUDE_CONFIG_DIR: join(acctRoot, "b") },
      };
      expect(() => validateRelayConfig({ workdir, agents: { x: agent } }, "t")).not.toThrow();
      const acct = accountEnv(agent as RelayAgent);
      expect(acct).toEqual({ env: {} });
    });
  });

  describe("laneKind", () => {
    test("sdk type returns claude-sdk", () => {
      expect(laneKind({ type: "sdk" } as RelayAgent)).toBe("claude-sdk");
    });

    test("cmd with Codex.exe returns codex", () => {
      expect(laneKind({ cmd: ["C:\\x\\Codex.exe"] } as RelayAgent)).toBe("codex");
    });

    test("cmd with agy returns agy", () => {
      expect(laneKind({ cmd: ["agy"] } as RelayAgent)).toBe("agy");
    });

    test("http type returns undefined", () => {
      expect(laneKind({ type: "http" } as RelayAgent)).toBeUndefined();
    });
  });

  describe("pickAccount", () => {
    test("selects lowest priority", () => {
      const agent = {
        accounts: [
          { id: "c", label: "C", configDir: "/c", priority: 3 },
          { id: "a", label: "A", configDir: "/a", priority: 1 },
          { id: "b", label: "B", configDir: "/b", priority: 2 },
        ],
      } as RelayAgent;
      expect(pickAccount(agent)?.id).toBe("a");
    });

    test("tie at same priority uses file order", () => {
      const agent = {
        accounts: [
          { id: "a", label: "A", configDir: "/a", priority: 1 },
          { id: "b", label: "B", configDir: "/b", priority: 1 },
        ],
      } as RelayAgent;
      expect(pickAccount(agent)?.id).toBe("a");
    });

    test("skips disabled accounts", () => {
      const agent = {
        accounts: [
          { id: "a", label: "A", configDir: "/a", priority: 1, disabled: true },
          { id: "b", label: "B", configDir: "/b", priority: 2 },
        ],
      } as RelayAgent;
      expect(pickAccount(agent)?.id).toBe("b");
    });

    test("all disabled returns undefined", () => {
      const agent = {
        accounts: [
          { id: "a", label: "A", configDir: "/a", priority: 1, disabled: true },
        ],
      } as RelayAgent;
      expect(pickAccount(agent)).toBeUndefined();
    });

    test("no accounts returns undefined", () => {
      const agent = {} as RelayAgent;
      expect(pickAccount(agent)).toBeUndefined();
    });

    test("input array is not reordered", () => {
      const accounts = [
        { id: "c", label: "C", configDir: "/c", priority: 3 },
        { id: "a", label: "A", configDir: "/a", priority: 1 },
        { id: "b", label: "B", configDir: "/b", priority: 2 },
      ];
      const agent = { accounts } as RelayAgent;
      pickAccount(agent);
      expect(accounts.map((a) => a.id)).toEqual(["c", "a", "b"]);
    });
  });

  describe("accountEnv per provider", () => {
    test("claude", () => {
      const agent = {
        cmd: ["claude", "-p"],
        accounts: [{ id: "a", label: "A", configDir: "/D", priority: 1 }],
      } as RelayAgent;
      const result = accountEnv(agent);
      expect(result).toEqual({ account: "a", env: { CLAUDE_CONFIG_DIR: "/D" } });
    });

    test("claude-sdk", () => {
      const agent = {
        type: "sdk" as const,
        accounts: [{ id: "a", label: "A", configDir: "/D", priority: 1 }],
      } as RelayAgent;
      const result = accountEnv(agent);
      expect(result).toEqual({ account: "a", env: { CLAUDE_CONFIG_DIR: "/D" } });
    });

    test("codex", () => {
      const agent = {
        cmd: ["codex"],
        accounts: [{ id: "a", label: "A", configDir: "/D", priority: 1 }],
      } as RelayAgent;
      const result = accountEnv(agent);
      expect(result).toEqual({ account: "a", env: { CODEX_HOME: "/D" } });
    });

    test("agy", () => {
      const agent = {
        cmd: ["agy"],
        accounts: [{ id: "a", label: "A", configDir: "/D", priority: 1 }],
      } as RelayAgent;
      const result = accountEnv(agent);
      expect(result).toEqual({
        account: "a",
        env: {
          USERPROFILE: "/D",
          HOME: "/D",
          APPDATA: join("/D", "AppData", "Roaming"),
          LOCALAPPDATA: join("/D", "AppData", "Local"),
        },
      });
    });

    test("an agy account that signed in for itself uses its own login file, another one the shared entry", () => {
      const own = join(acctRoot, "agy-own");
      mkdirSync(join(own, ".gemini", "antigravity-cli"), { recursive: true });
      writeFileSync(join(own, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "{}");
      const env = (configDir: string) => accountEnv({ cmd: ["agy"], accounts: [{ id: "a", label: "A", configDir, priority: 1 }] } as unknown as RelayAgent).env;
      expect(env(own).AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
      expect(env(join(acctRoot, "agy-shared"))).not.toHaveProperty("AGY_CLI_FORCE_FILE_TOKEN_STORAGE");
    });
  });

  describe("runAgent env merge", () => {
    test("account env overrides agent.env", async () => {
      const dirA = join(acctRoot, "a");
      const dirB = join(acctRoot, "b");
      const agent: RelayAgent = {
        cmd: [bin, "-e", "console.log('CH='+process.env.CODEX_HOME+' X='+process.env.X)"],
        roles: [],
        env: { X: "1", CODEX_HOME: "from-env" },
        accounts: [
          { id: "b", label: "B", configDir: dirB, priority: 2 },
          { id: "a", label: "A", configDir: dirA, priority: 1 },
        ],
      };
      const res = await runAgent(agent, "", workdir);
      expect(res.ok).toBe(true);
      expect(res.output).toContain(`CH=${dirA}`);
      expect(res.output).toContain("X=1");
      expect(res.account).toBe("a");
    }, 60000);

    test("no accounts keeps agent.env", async () => {
      const agent: RelayAgent = {
        cmd: [bin, "-e", "console.log('CH='+process.env.CODEX_HOME+' X='+process.env.X)"],
        roles: [],
        env: { X: "1", CODEX_HOME: "from-env" },
      };
      const res = await runAgent(agent, "", workdir);
      expect(res.ok).toBe(true);
      expect(res.output).toContain("CH=from-env");
      expect(res.account).toBeUndefined();
    }, 60000);

    test("buildLocalBaseEnv strips CLAUDE* and ANTHROPIC* case-insensitively without mutating input", () => {
      const input: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        claude_code_x: "secret",
        ANTHROPIC_FOO: "bar",
        OTHER_VAR: "keep",
      };
      const out = buildLocalBaseEnv(input);
      expect(out.PATH).toBe("/usr/bin");
      expect(out.OTHER_VAR).toBe("keep");
      expect(out.claude_code_x).toBeUndefined();
      expect(out.ANTHROPIC_FOO).toBeUndefined();
      expect(input.claude_code_x).toBe("secret");
      expect(input.ANTHROPIC_FOO).toBe("bar");
    });

    test("buildLocalBaseEnv caps a single file read at 8000 tokens, replacing any inherited cap", () => {
      expect(buildLocalBaseEnv({ CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: "99999" }).CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS).toBe("8000");
    });

    test("local agent strips inherited CLAUDE* and ANTHROPIC* env and skips ENABLE_PROMPT_CACHING_1H", async () => {
      const prevOAuth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      const prevAuth = process.env.ANTHROPIC_AUTH_TOKEN;
      const prevKey = process.env.ANTHROPIC_API_KEY;
      process.env.CLAUDE_CODE_OAUTH_TOKEN = "inherited";
      process.env.ANTHROPIC_AUTH_TOKEN = "inherited";
      process.env.ANTHROPIC_API_KEY = "inherited";
      try {
        const script = "console.log(JSON.stringify({oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN,auth:process.env.ANTHROPIC_AUTH_TOKEN,key:process.env.ANTHROPIC_API_KEY,cache:process.env.ENABLE_PROMPT_CACHING_1H}))";

        const localWithEnv: RelayAgent = {
          cmd: [bin, "-e", script],
          roles: [],
          local: true,
          env: { ANTHROPIC_API_KEY: "lane-key" },
        };
        const r1 = await runAgent(localWithEnv, "", workdir);
        expect(r1.ok).toBe(true);
        expect(r1.output).not.toContain("inherited");
        const parsed1 = JSON.parse(r1.output.trim());
        expect(parsed1.key).toBe("lane-key");
        expect(parsed1.oauth).toBeUndefined();
        expect(parsed1.auth).toBeUndefined();
        expect(parsed1.cache).toBeUndefined();

        const localNoEnv: RelayAgent = {
          cmd: [bin, "-e", script],
          roles: [],
          local: true,
        };
        const r2 = await runAgent(localNoEnv, "", workdir);
        expect(r2.ok).toBe(true);
        expect(r2.output).not.toContain("inherited");
        const parsed2 = JSON.parse(r2.output.trim());
        expect(parsed2.oauth).toBeUndefined();
        expect(parsed2.auth).toBeUndefined();
        expect(parsed2.key).toBeUndefined();
        expect(parsed2.cache).toBeUndefined();

        const hosted: RelayAgent = {
          cmd: [bin, "-e", script],
          roles: [],
        };
        const r3 = await runAgent(hosted, "", workdir);
        expect(r3.ok).toBe(true);
        const parsed3 = JSON.parse(r3.output.trim());
        expect(parsed3.oauth).toBe("inherited");
        expect(parsed3.auth).toBe("inherited");
        expect(parsed3.key).toBe("inherited");
        expect(parsed3.cache).toBe("1");
      } finally {
        if (prevOAuth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
        else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevOAuth;
        if (prevAuth === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
        else process.env.ANTHROPIC_AUTH_TOKEN = prevAuth;
        if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prevKey;
      }
    }, 60000);

    test("runAgent on loaded legacy deepseek agent strips inherited CLAUDE* and ANTHROPIC* env", async () => {
      const prevOAuth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      const prevAuth = process.env.ANTHROPIC_AUTH_TOKEN;
      const prevKey = process.env.ANTHROPIC_API_KEY;
      process.env.CLAUDE_CODE_OAUTH_TOKEN = "inherited";
      process.env.ANTHROPIC_AUTH_TOKEN = "inherited";
      process.env.ANTHROPIC_API_KEY = "inherited";
      const dir = mkdtempSync(join(tmpdir(), "acct-legacy-"));
      try {
        const script = "console.log(JSON.stringify({oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN,auth:process.env.ANTHROPIC_AUTH_TOKEN,key:process.env.ANTHROPIC_API_KEY,cache:process.env.ENABLE_PROMPT_CACHING_1H}))";
        const cfgPath = join(dir, "relay.json");
        writeFileSync(
          cfgPath,
          JSON.stringify({
            workdir,
            agents: {
              deepseek: { cmd: [bin, "-e", script], roles: [] },
            },
          }),
          "utf-8",
        );
        const cfg = loadRelayConfig(cfgPath);
        const r = await runAgent(cfg.agents.deepseek, "", workdir);
        expect(r.ok).toBe(true);
        expect(r.output).not.toContain("inherited");
        const parsed = JSON.parse(r.output.trim());
        expect(parsed.oauth).toBeUndefined();
        expect(parsed.auth).toBeUndefined();
        expect(parsed.key).toBeUndefined();
        expect(parsed.cache).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
        if (prevOAuth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
        else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevOAuth;
        if (prevAuth === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
        else process.env.ANTHROPIC_AUTH_TOKEN = prevAuth;
        if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prevKey;
      }
    }, 60000);
  });
});
