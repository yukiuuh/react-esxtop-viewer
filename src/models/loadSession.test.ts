import { describe, expect, test } from "vite-plus/test";
import { nextLoadSessionId } from "./loadSession";

describe("nextLoadSessionId", () => {
  test("creates distinct load-scoped IDs", () => {
    const firstId = nextLoadSessionId();
    const secondId = nextLoadSessionId();

    expect(firstId).toMatch(/^load-[0-9a-f-]{36}$/u);
    expect(secondId).toMatch(/^load-[0-9a-f-]{36}$/u);
    expect(secondId).not.toBe(firstId);
  });
});
