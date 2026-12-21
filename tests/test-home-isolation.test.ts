import { describe, expect, it } from "vitest";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

describe("test process isolation", () => {
  it("never runs against the real home, relay.json or Claude credentials", () => {
    const real = resolve(userInfo().homedir).toLowerCase();
    expect(resolve(homedir()).toLowerCase()).not.toBe(real);
    expect(resolve(process.env.VIBEOPS_RELAY_CONFIG!).toLowerCase()).not.toBe(join(real, ".vibeops", "relay.json"));
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(process.env.MEMORY_EXTRACTOR_URL).toBeTruthy();
  });
});
