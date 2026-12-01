import { describe, expect, it } from "vitest";
import { needsEmailConfirmation } from "@/lib/auth/confirmation";

describe("the confirm-your-email lock", () => {
  it("locks out someone who signed up and has not opened the link", () => {
    expect(needsEmailConfirmation({ emailVerifiedAt: null }, true)).toBe(true);
  });

  it("opens once the address is confirmed", () => {
    expect(needsEmailConfirmation({ emailVerifiedAt: new Date("2026-01-01T00:00:00Z") }, true)).toBe(false);
  });

  it("never locks an installation that cannot send email, because no link could be opened", () => {
    expect(needsEmailConfirmation({ emailVerifiedAt: null }, false)).toBe(false);
    expect(needsEmailConfirmation({ emailVerifiedAt: new Date("2026-01-01T00:00:00Z") }, false)).toBe(false);
  });
});
