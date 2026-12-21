import { expect, test } from "vitest";
import { pickAgents, escalate, pairsForRole, type AgentModelPair } from "../src/forge/router.js";
import type { RelayConfig } from "../src/relay/config.js";

function config(): RelayConfig {
  return {
    workdir: "/tmp",
    agents: {
      multi: {
        cmd: ["multi", "{model}"],
        roles: ["plan", "work", "review"],
        models: [
          { name: "cheap-lo", tier: "cheap", quality: 2 },
          { name: "cheap-hi", tier: "cheap", quality: 4 },
          { name: "free-lo", tier: "free", quality: 1 },
          { name: "expensive-hi", tier: "expensive", quality: 5 },
        ],
      },
      plain: {
        cmd: ["plain"],
        roles: ["work"],
      },
    },
  };
}

test("pairsForRole: kimi lane skipped for work, kept for plan", () => {
  const cfg: RelayConfig = { workdir: ".", agents: {
    kimi: { cmd: ["kimi"], roles: ["plan", "work"] },
    plain: { cmd: ["x"], roles: ["plan", "work"] },
  } };
  expect(pairsForRole(cfg, "work").some((p) => p.agent === "kimi")).toBe(false);
  expect(pairsForRole(cfg, "work").some((p) => p.agent === "plain")).toBe(true);
  expect(pairsForRole(cfg, "plan").some((p) => p.agent === "kimi")).toBe(true);
});

test("pairsForRole: model-less agents default to tier cheap, quality 3", () => {
  const pairs = pairsForRole(config(), "work");
  const plain = pairs.find((p) => p.agent === "plain");
  expect(plain).toEqual({ agent: "plain", tier: "cheap", quality: 3 });
});

test("cheapest-first: lowest tier wins overall", () => {
  // "review" only has "multi" -> free-lo (tier free) beats every cheap/expensive model.
  const picks = pickAgents(config(), "cheapest-first");
  expect(picks.review).toEqual({ agent: "multi", model: "free-lo" });
});

test("cheapest-first tiebreak: same tier prefers higher quality", () => {
  const cfg: RelayConfig = {
    workdir: "/tmp",
    agents: {
      a: { cmd: ["a"], roles: ["plan", "work", "review"], models: [{ name: "a-lo", tier: "cheap", quality: 2 }] },
      b: { cmd: ["b"], roles: ["plan", "work", "review"], models: [{ name: "b-hi", tier: "cheap", quality: 4 }] },
    },
  };
  expect(pickAgents(cfg, "cheapest-first").plan).toEqual({ agent: "b", model: "b-hi" });
});

test("quality-first: highest quality wins, tier tiebreaks toward cheaper", () => {
  const picks = pickAgents(config(), "quality-first");
  expect(picks.plan).toEqual({ agent: "multi", model: "expensive-hi" });
});

test("quality-first tiebreak: same quality prefers the cheaper tier", () => {
  const cfg: RelayConfig = {
    workdir: "/tmp",
    agents: {
      a: { cmd: ["a"], roles: ["plan", "work", "review"], models: [{ name: "a-exp", tier: "expensive", quality: 4 }] },
      b: { cmd: ["b"], roles: ["plan", "work", "review"], models: [{ name: "b-cheap", tier: "cheap", quality: 4 }] },
    },
  };
  expect(pickAgents(cfg, "quality-first").plan).toEqual({ agent: "b", model: "b-cheap" });
});

test("balanced: plan/review use quality-first, work uses cheapest-first", () => {
  const picks = pickAgents(config(), "balanced");
  expect(picks.plan).toEqual({ agent: "multi", model: "expensive-hi" });
  expect(picks.review).toEqual({ agent: "multi", model: "expensive-hi" });
  expect(picks.work).toEqual({ agent: "multi", model: "free-lo" });
});

test("pickAgents defaults to balanced when no strategy given", () => {
  expect(pickAgents(config())).toEqual(pickAgents(config(), "balanced"));
});

test("pickAgents throws when no agent is configured for a role", () => {
  const cfg: RelayConfig = { workdir: "/tmp", agents: { a: { cmd: ["a"], roles: ["plan"] } } };
  expect(() => pickAgents(cfg, "balanced")).toThrow(/no agent configured for role "work"/);
});

const escalationPairs: AgentModelPair[] = [
  { agent: "multi", model: "cheap-lo", tier: "cheap", quality: 2 },
  { agent: "multi", model: "cheap-hi", tier: "cheap", quality: 4 },
  { agent: "multi", model: "expensive-hi", tier: "expensive", quality: 5 },
];

test("escalate: 0 or 1 prior FAILs keep the strategy pick", () => {
  const base = { agent: "multi", model: "cheap-lo" };
  expect(escalate(escalationPairs, base, 0)).toEqual(base);
  expect(escalate(escalationPairs, base, 1)).toEqual(base);
});

test("escalate: 2+ prior FAILs step up to the next-higher-quality pair", () => {
  const base = { agent: "multi", model: "cheap-lo" }; // quality 2
  expect(escalate(escalationPairs, base, 2)).toEqual({ agent: "multi", model: "cheap-hi" }); // quality 4
  expect(escalate(escalationPairs, base, 3)).toEqual({ agent: "multi", model: "cheap-hi" }); // no further stacking
});

test("escalate: already at the top pair is capped, not thrown", () => {
  const top = { agent: "multi", model: "expensive-hi" }; // quality 5, nothing higher
  expect(escalate(escalationPairs, top, 5)).toEqual(top);
});

test("escalate: base pair not in config keeps the base pick", () => {
  const missing = { agent: "unknown", model: "model" };
  expect(escalate(escalationPairs, missing, 2)).toEqual(missing);
});

test("escalate: candidates come from the base lane only", () => {
  const pairs: AgentModelPair[] = [
    { agent: "lane-a", model: "m1", tier: "cheap", quality: 2 },
    { agent: "lane-b", model: "m2", tier: "expensive", quality: 5 },
  ];
  const base = { agent: "lane-a", model: "m1" };
  expect(escalate(pairs, base, 2)).toEqual(base);
});

test("escalate: model match is case-insensitive", () => {
  const base = { agent: "multi", model: "CHEAP-LO" };
  expect(escalate(escalationPairs, base, 2)).toEqual({ agent: "multi", model: "cheap-hi" });
});

test("escalate: equal quality breaks ties on the cheaper tier", () => {
  const pairs: AgentModelPair[] = [
    { agent: "a", model: "base", tier: "free", quality: 1 },
    { agent: "a", model: "costly", tier: "expensive", quality: 4 },
    { agent: "a", model: "thrifty", tier: "cheap", quality: 4 },
  ];
  expect(escalate(pairs, { agent: "a", model: "base" }, 2)).toEqual({ agent: "a", model: "thrifty" });
});

test("pickAgents: down lanes are skipped, but still picked when nothing else can take the role", () => {
  const cfg: RelayConfig = { workdir: ".", agents: {
    local: { cmd: ["l"], roles: ["plan", "work", "review"], models: [{ name: "m", tier: "free", quality: 5 }] },
    cloud: { cmd: ["c"], roles: ["work"], models: [{ name: "n", tier: "expensive", quality: 1 }] },
  } };
  expect(pickAgents(cfg, "cheapest-first").work.agent).toBe("local");
  const picks = pickAgents(cfg, "cheapest-first", new Set(["local"]));
  expect(picks.work).toEqual({ agent: "cloud", model: "n" });
  expect(picks.plan).toEqual({ agent: "local", model: "m" });
});
