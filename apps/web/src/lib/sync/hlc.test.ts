import { describe, expect, it } from "vitest";
import {
  HLC_MAX_COUNTER,
  HlcClockDriftError,
  compareHlc,
  formatHlc,
  parseHlc,
  receiveHlc,
  tickHlc,
} from "./hlc";

describe("HLC (Hybrid Logical Clock)", () => {
  it("formats and parses canonical HLC strings with lexicographical order", () => {
    const a = formatHlc({ wallMs: 1_798_804_800_000, counter: 0, deviceId: "dev_a" });
    const b = formatHlc({ wallMs: 1_798_804_800_000, counter: 1, deviceId: "dev_a" });
    const c = formatHlc({ wallMs: 1_798_804_800_000, counter: 1, deviceId: "dev_b" });
    const d = formatHlc({ wallMs: 1_798_804_800_001, counter: 0, deviceId: "dev_a" });

    expect(a).toBe("1798804800000:0000:dev_a");
    expect(b).toBe("1798804800000:0001:dev_a");
    expect(parseHlc(b)).toEqual({
      wallMs: 1_798_804_800_000,
      counter: 1,
      deviceId: "dev_a",
    });

    expect(compareHlc(a, b)).toBe(-1);
    expect(compareHlc(b, c)).toBe(-1);
    expect(compareHlc(c, d)).toBe(-1);
    expect(compareHlc(d, d)).toBe(0);
    expect([d, b, c, a].sort()).toEqual([a, b, c, d]);
  });

  it("stays strictly monotonic across same-ms ticks and backward clock jumps", () => {
    const s1 = tickHlc(null, "dev_1", 1_700_000_000_000);
    const s2 = tickHlc(s1, "dev_1", 1_700_000_000_000);
    // Clock jumps backwards by 10 seconds
    const s3 = tickHlc(s2, "dev_1", 1_699_999_990_000);
    // Clock advances forward
    const s4 = tickHlc(s3, "dev_1", 1_700_000_000_500);

    expect(s1).toEqual({ wallMs: 1_700_000_000_000, counter: 0, deviceId: "dev_1" });
    expect(s2).toEqual({ wallMs: 1_700_000_000_000, counter: 1, deviceId: "dev_1" });
    expect(s3).toEqual({ wallMs: 1_700_000_000_000, counter: 2, deviceId: "dev_1" });
    expect(s4).toEqual({ wallMs: 1_700_000_000_500, counter: 0, deviceId: "dev_1" });

    const formatted = [s1, s2, s3, s4].map(formatHlc);
    for (let i = 1; i < formatted.length; i++) {
      expect(compareHlc(formatted[i - 1]!, formatted[i]!)).toBe(-1);
    }
  });

  it("advances wallMs when counter overflows 0xffff", () => {
    const nearMax = { wallMs: 1_700_000_000_000, counter: HLC_MAX_COUNTER, deviceId: "dev_1" };
    const next = tickHlc(nearMax, "dev_1", 1_700_000_000_000);
    expect(next).toEqual({ wallMs: 1_700_000_000_001, counter: 0, deviceId: "dev_1" });
    expect(compareHlc(formatHlc(nearMax), formatHlc(next))).toBe(-1);
  });

  it("merges remote timestamps monotonically and rejects excessive future clock drift", () => {
    const now = 1_700_000_000_000;
    const local = { wallMs: now, counter: 3, deviceId: "dev_a" };

    // Remote ahead within drift tolerance (5s ahead)
    const remoteAhead = formatHlc({ wallMs: now + 5_000, counter: 7, deviceId: "dev_b" });
    const merged1 = receiveHlc(local, remoteAhead, "dev_a", now);
    expect(merged1).toEqual({ wallMs: now + 5_000, counter: 8, deviceId: "dev_a" });
    expect(compareHlc(remoteAhead, formatHlc(merged1))).toBe(-1);
    expect(compareHlc(formatHlc(local), formatHlc(merged1))).toBe(-1);

    // Remote equal wallMs
    const remoteEqual = formatHlc({ wallMs: now, counter: 10, deviceId: "dev_b" });
    const merged2 = receiveHlc(local, remoteEqual, "dev_a", now);
    expect(merged2).toEqual({ wallMs: now, counter: 11, deviceId: "dev_a" });

    // Remote beyond drift tolerance (> 60s ahead)
    const remoteWayAhead = formatHlc({ wallMs: now + 120_000, counter: 0, deviceId: "dev_b" });
    expect(() => receiveHlc(local, remoteWayAhead, "dev_a", now)).toThrow(
      HlcClockDriftError,
    );
  });
});
