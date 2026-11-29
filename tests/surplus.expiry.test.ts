import { describe, expect, it } from "vitest";
import {
  daysUntilBrusselsExpiry,
  endOfBrusselsDay,
  expiryLabelFor,
  isExpiringSoon,
  isPastBrusselsExpiry,
  parseExpiresAtInput,
  toBrusselsYmd,
} from "@/modules/user/surplus/surplus.expiry";

describe("surplus.expiry", () => {
  it("treats date-only input as noon UTC", () => {
    const d = parseExpiresAtInput("2030-06-15");
    expect(d.toISOString()).toBe("2030-06-15T12:00:00.000Z");
  });

  it("labels today / future / past", () => {
    expect(expiryLabelFor(0)).toBe("Expires today");
    expect(expiryLabelFor(1)).toBe("Expires in 1 day");
    expect(expiryLabelFor(5)).toBe("Expires in 5 days");
    expect(expiryLabelFor(-1)).toBe("Expired");
    expect(expiryLabelFor(null)).toBeNull();
  });

  it("marks ≤30 days as expiring soon", () => {
    expect(isExpiringSoon(0)).toBe(true);
    expect(isExpiringSoon(30)).toBe(true);
    expect(isExpiringSoon(31)).toBe(false);
    expect(isExpiringSoon(-1)).toBe(false);
    expect(isExpiringSoon(null)).toBe(false);
  });

  it("keeps a listing valid until end of Brussels calendar day", () => {
    const expires = parseExpiresAtInput("2030-01-10");
    const sameMorning = new Date("2030-01-10T08:00:00.000Z");
    expect(isPastBrusselsExpiry(expires, sameMorning)).toBe(false);
    expect(daysUntilBrusselsExpiry(expires, sameMorning)).toBe(0);

    const afterEnd = new Date(endOfBrusselsDay(expires).getTime() + 1);
    expect(isPastBrusselsExpiry(expires, afterEnd)).toBe(true);
  });

  it("formats Brussels YMD stably", () => {
    expect(toBrusselsYmd(new Date("2030-06-15T12:00:00.000Z"))).toBe(
      "2030-06-15",
    );
  });
});
