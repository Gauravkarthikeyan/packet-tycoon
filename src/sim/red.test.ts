import { describe, expect, it } from "vitest";
import { Network } from "./network";
import { DropTail } from "./queue";
import { Red, RED_DEFAULTS, redFor, type RedConfig } from "./red";
import type { Packet } from "./types";

const base = { rate: 1000, propDelay: 20, ackDelay: 20 };
const red = (over: Partial<RedConfig> = {}) =>
  new Red({ capacity: 120, minThreshold: 15, maxThreshold: 45, ...RED_DEFAULTS, maxP: 0.02, ...over });
const pkt = (seq: number): Packet => ({ flow: 0, seq, sentAt: 0, retransmit: false });

describe("Red", () => {
  it("never drops early while the average stays under minThreshold", () => {
    const q = red();
    for (let i = 0; i < 10; i++) expect(q.enqueue(pkt(i), i)).toBe(true);
    expect(q.earlyDrops).toBe(0);
  });

  it("rejects nonsense thresholds", () => {
    expect(() => red({ minThreshold: 50, maxThreshold: 40 })).toThrow(RangeError);
    expect(() => red({ maxThreshold: 500 })).toThrow(RangeError);
  });

  it("is deterministic for a given seed", () => {
    const runOnce = (seed: number) => {
      const q = red({ seed });
      new Network({ ...base, queue: q, flows: 4 }).run(10_000);
      return q.earlyDrops;
    };
    expect(runOnce(7)).toBe(runOnce(7));
  });

  it("keeps delay low with four flows, where a drop-tail buffer of the same size bloats", () => {
    const r = new Network({ ...base, queue: red(), flows: 4 });
    const dt = new Network({ ...base, queue: new DropTail(120), flows: 4 });
    r.run(20_000);
    dt.run(20_000);
    expect(r.delayPercentile(0.95)).toBeLessThan(dt.delayPercentile(0.95) / 3);
    expect(r.utilization).toBeGreaterThan(0.95);
  });

  // Regression: with the paper's small weight, the average lagged the queue,
  // crossed maxThreshold, every arrival was dropped, the senders stalled, and
  // the average never decayed. Utilisation collapsed to about 1 %.
  it("recovers after a burst thanks to the idle-time correction", () => {
    const n = new Network({ ...base, queue: red({ weight: 0.002, minThreshold: 10, maxThreshold: 30 }), flows: 4 });
    n.run(20_000);
    expect(n.utilization).toBeGreaterThan(0.9);
  });

  it("redFor picks thresholds that fit any buffer size", () => {
    expect(redFor(120).config).toMatchObject({ minThreshold: 15, maxThreshold: 45 });
    for (const cap of [5, 6, 10, 40, 400]) {
      const { minThreshold, maxThreshold } = redFor(cap).config;
      expect(minThreshold).toBeLessThan(maxThreshold);
      expect(maxThreshold).toBeLessThanOrEqual(cap);
    }
  });
});
