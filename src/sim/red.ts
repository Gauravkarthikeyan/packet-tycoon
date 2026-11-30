import { DropTail } from "./queue";
import type { Packet, QueueDiscipline } from "./types";
import { mulberry32 } from "./rng";

export interface RedConfig {
  capacity: number;
  /** Below this average queue length, never drop early. */
  minThreshold: number;
  /** At or above it, drop every arrival. */
  maxThreshold: number;
  /** Drop probability as the average reaches maxThreshold. */
  maxP: number;
  /** Weight of each new sample in the moving average. */
  weight: number;
  /** Packets the link sends per ms; sizes the idle-time correction. */
  packetsPerMs: number;
  seed: number;
}

export const RED_DEFAULTS = { maxP: 0.1, weight: 0.02, packetsPerMs: 1, seed: 1 } as const;

/**
 * Random Early Detection (Floyd & Jacobson, 1993). Instead of waiting for the
 * buffer to overflow and dropping a burst from everyone at once, it drops
 * single arrivals at random as the *average* queue grows. Different flows get
 * hit at different times, so they don't all halve together.
 *
 * Simplified: the "gentle" ramp above maxThreshold is replaced by dropping
 * everything. The idle-time correction is NOT optional: without it, a burst
 * pushes the average over maxThreshold, every arrival gets dropped, the senders
 * stall into timeouts, arrivals stop, and an average that only updates on
 * arrivals never comes back down. (The sim did exactly that at 1 % utilisation.)
 */
export class Red implements QueueDiscipline {
  readonly name = "RED";
  private readonly fifo: DropTail;
  private readonly random: () => number;
  /** Exponentially weighted moving average of the queue length. */
  avg = 0;
  /** Arrivals since the last early drop; spreads drops out evenly. */
  private count = -1;
  earlyDrops = 0;
  /** When the queue last went empty, for the idle-time correction. */
  private idleSince: number | undefined = 0;

  constructor(readonly config: RedConfig) {
    const { minThreshold: min, maxThreshold: max, capacity } = config;
    if (!(min >= 0 && min < max && max <= capacity)) {
      throw new RangeError("need 0 <= minThreshold < maxThreshold <= capacity");
    }
    this.fifo = new DropTail(capacity);
    this.random = mulberry32(config.seed);
  }

  get capacity(): number {
    return this.fifo.capacity;
  }

  get length(): number {
    return this.fifo.length;
  }

  enqueue(pkt: Packet, now: number): boolean {
    const { minThreshold: min, maxThreshold: max, maxP, weight, packetsPerMs } = this.config;
    if (this.idleSince !== undefined) {
      // As if the link had seen one empty-queue sample per packet it could have sent.
      const missed = (now - this.idleSince) * packetsPerMs;
      this.avg *= (1 - weight) ** missed;
      // Still idle until a packet is actually accepted; restart the clock so an
      // early-dropped arrival doesn't switch the correction off.
      this.idleSince = now;
    }
    this.avg += weight * (this.fifo.length - this.avg);

    if (this.avg >= max) return this.early();
    if (this.avg >= min) {
      this.count++;
      const pb = (maxP * (this.avg - min)) / (max - min);
      // Grows with every arrival since the last drop, so drops come out evenly
      // spaced instead of clumped (the "count" trick from the paper).
      const pa = pb / Math.max(1e-9, 1 - this.count * pb);
      if (this.count * pb >= 1 || this.random() < pa) return this.early();
    } else {
      this.count = -1;
    }
    const accepted = this.fifo.enqueue(pkt);
    if (accepted) this.idleSince = undefined;
    return accepted;
  }

  private early(): false {
    this.earlyDrops++;
    this.count = 0;
    return false;
  }

  dequeue(now: number): Packet | undefined {
    const pkt = this.fifo.dequeue();
    // Stamp the moment the queue *becomes* empty. The link polls an empty queue
    // every tick, and re-stamping then would make every idle period look 1 ms long.
    if (pkt && this.fifo.length === 0) this.idleSince = now;
    return pkt;
  }

  remove(index: number): Packet | undefined {
    return this.fifo.remove(index);
  }

  packets(): readonly Packet[] {
    return this.fifo.packets();
  }
}

/**
 * Sensible RED settings for a buffer of `capacity` packets: start dropping at
 * an eighth of the buffer (at least 5 packets), drop everything at three times
 * that. For 120 packets that's 15–45, the setting the README tables use.
 */
export function redFor(capacity: number, seed = RED_DEFAULTS.seed): Red {
  const minThreshold = Math.max(5, Math.round(capacity / 8));
  const maxThreshold = Math.min(capacity, minThreshold * 3);
  return new Red({ capacity, minThreshold: Math.min(minThreshold, maxThreshold - 1), maxThreshold, ...RED_DEFAULTS, maxP: 0.02, seed });
}
