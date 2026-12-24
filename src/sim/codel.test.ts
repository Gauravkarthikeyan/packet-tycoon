import { describe, expect, it } from "vitest";
import { Codel, CODEL_DEFAULTS, codelFor } from "./codel";
import { Network } from "./network";
import type { Packet } from "./types";

const base = { rate: 1000, propDelay: 20, ackDelay: 20 };
const pkt = (seq: number, enqueuedAt: number): Packet => ({ flow: 0, seq, sentAt: enqueuedAt, retransmit: false, enqueuedAt });

/** Fill the queue at t = 0, then let the link take one packet per ms; when does CoDel drop? */
function dropTimes(packets: number, until: number): number[] {
  const q = new Codel({ capacity: packets, ...CODEL_DEFAULTS });
  for (let i = 0; i < packets; i++) q.enqueue(pkt(i, 0));
  const times: number[] = [];
  for (let now = 1; now <= until; now++) {
    q.dequeue(now);
    for (const _ of q.takeDropped()) times.push(now);
  }
  return times;
}

describe("Codel", () => {
  it("never drops packets that waited less than the target", () => {
    const q = codelFor(100);
    for (let now = 1; now < 2000; now++) {
      q.enqueue(pkt(now, now));
      q.enqueue(pkt(now, now));
      q.dequeue(now + 3);
      q.dequeue(now + 4);
    }
    expect(q.headDrops).toBe(0);
  });

  it("waits a whole interval above target before the first drop", () => {
    const [first] = dropTimes(1000, 1000);
    // Above target from t = 5, so one interval later.
    expect(first).toBe(CODEL_DEFAULTS.target + CODEL_DEFAULTS.interval);
  });

  it("drops faster the longer the queue refuses to shrink: interval / sqrt(count)", () => {
    const t = dropTimes(1000, 1000).slice(0, 5);
    const gaps = t.slice(1).map((x, i) => x - t[i]!);
    expect(gaps).toEqual([100, 71, 58, 50].map((g) => expect.closeTo(g, 0)));
  });

  it("hands its head drops to the network, which counts them as losses", () => {
    const q = codelFor(5000); // too big to overflow, so every loss is a CoDel drop
    const net = new Network({ ...base, queue: q, flows: 8 });
    net.run(10_000);
    const lost = net.senders.reduce((sum, s, i) => sum + net.flowLoss(i) * s.stats.sent, 0);
    expect(q.headDrops).toBeGreaterThan(0);
    expect(Math.round(lost)).toBe(q.headDrops);
  });

  it("keeps delay low without being tuned to the buffer or the number of flows", () => {
    for (const [flows, buffer] of [
      [4, 120],
      [4, 300],
      [8, 120],
      [8, 300],
    ] as const) {
      const net = new Network({ ...base, queue: codelFor(buffer), flows });
      net.run(20_000);
      expect(net.delayPercentile(0.95)).toBeLessThanOrEqual(30);
      expect(net.utilization).toBeGreaterThan(0.97);
    }
  });
});
