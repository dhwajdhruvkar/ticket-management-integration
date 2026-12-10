import { describe, expect, it } from "vitest";
import { formatCompactMinutes, formatMinutes } from "@/lib/dashboardDurations";

describe("Home dashboard durations", () => {
  it("keeps the old format below 24 hours", () => {
    expect([null, 0, 45, 60, 61, 1439].map(formatMinutes)).toEqual(["—", "0m", "45m", "1h 0m", "1h 1m", "23h 59m"]);
    expect([0, 45, 90, 1439].map(formatCompactMinutes)).toEqual(["0m", "45m", "1.5h", "24.0h"]);
  });

  it("switches to days from 24 hours", () => {
    expect(formatMinutes(1440)).toBe("1d 0h 0m");
    expect(formatMinutes(3202 * 60 + 32)).toBe("133d 10h 32m");
    expect(formatMinutes(1439.6)).toBe("1d 0h 0m");
    expect([1440, 2160].map(formatCompactMinutes)).toEqual(["1.0d", "1.5d"]);
  });
});
