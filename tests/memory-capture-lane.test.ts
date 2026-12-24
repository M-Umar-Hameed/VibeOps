import { afterAll, describe, expect, it, vi } from "vitest";

const sdk = vi.fn();
vi.mock("../src/chat/agent.js", () => ({ runChatTurn: (...a: unknown[]) => sdk(...a) }));

import { createActor } from "../src/services/actors.js";
import { captureMemory } from "../src/services/memory-capture.js";

afterAll(() => { delete process.env.MEMORY_EXTRACTOR_URL; });

describe("memory capture of another lane", () => {
  it("never falls back to the Claude account", async () => {
    process.env.MEMORY_EXTRACTOR_URL = "http://127.0.0.1:9/v1";
    sdk.mockResolvedValue({ ok: false, text: "" });
    const { actor } = await createActor({ name: `lane-${Math.random()}`, kind: "human" });
    await captureMemory({ actorId: actor.id, text: "x", claude: false });
    expect(sdk).not.toHaveBeenCalled();
    await captureMemory({ actorId: actor.id, text: "x" });
    expect(sdk).toHaveBeenCalledTimes(1);
  });
});
