import { DropTail } from "./queue";
import type { Packet, QueueDiscipline } from "./types";

export interface CodelConfig {
  capacity: number;
  /** Acceptable standing queueing delay (ms). */
  target: number;
  /** How long the delay must stay above target before dropping starts (ms), about a worst-case RTT. */
  interval: number;
}

export const CODEL_DEFAULTS = { target: 5, interval: 100 } as const;

/**
 * CoDel, "Controlled Delay" (Nichols & Jacobson, 2012; RFC 8289). RED watches
 * how long the queue is; CoDel watches how long each packet *waited*, measured
 * as it leaves. A burst that drains quickly is fine. Only when even the
 * shortest wait over a whole interval stays above target does it start
 * dropping, at the head (the oldest packet, the one whose loss the sender
 * notices soonest: level 2's finding), and it drops faster the longer the
 * queue refuses to shrink: the next drop comes interval / sqrt(count) later.
 *
 * No knobs to tune per link, which is the point: the defaults are the RFC's.
 */
export class Codel implements QueueDiscipline {
  readonly name = "CoDel";
  private readonly fifo: DropTail;
  /** When the delay first went above target; 0 = it's below. */
  private firstAboveTime = 0;
  dropping = false;
  private dropNext = 0;
  private count = 0;
  private lastCount = 0;
  private dropped: Packet[] = [];
  headDrops = 0;

  constructor(readonly config: CodelConfig) {
    this.fifo = new DropTail(config.capacity);
  }

  get capacity(): number {
    return this.fifo.capacity;
  }

  get length(): number {
    return this.fifo.length;
  }

  enqueue(pkt: Packet): boolean {
    return this.fifo.enqueue(pkt);
  }

  dequeue(now: number): Packet | undefined {
    let pkt = this.fifo.dequeue();
    let okToDrop = this.shouldDrop(pkt, now);
    if (this.dropping) {
      if (!okToDrop) {
        this.dropping = false;
      } else {
        while (now >= this.dropNext && this.dropping) {
          this.drop(pkt!);
          this.count++;
          pkt = this.fifo.dequeue();
          okToDrop = this.shouldDrop(pkt, now);
          if (!okToDrop) this.dropping = false;
          else this.dropNext = this.controlLaw(this.dropNext);
        }
      }
    } else if (okToDrop) {
      this.drop(pkt!);
      pkt = this.fifo.dequeue();
      this.shouldDrop(pkt, now);
      this.dropping = true;
      // Coming back soon after the last dropping state: resume near its rate.
      const delta = this.count - this.lastCount;
      this.count = delta > 1 && now - this.dropNext < 16 * this.config.interval ? delta : 1;
      this.dropNext = this.controlLaw(now);
      this.lastCount = this.count;
    }
    return pkt;
  }

  /** Packets dropped at the head since the last call, for the network's loss counts. */
  takeDropped(): Packet[] {
    const out = this.dropped;
    this.dropped = [];
    return out;
  }

  remove(index: number): Packet | undefined {
    return this.fifo.remove(index);
  }

  packets(): readonly Packet[] {
    return this.fifo.packets();
  }

  private drop(pkt: Packet): void {
    this.dropped.push(pkt);
    this.headDrops++;
  }

  private controlLaw(t: number): number {
    return t + this.config.interval / Math.sqrt(this.count);
  }

  private shouldDrop(pkt: Packet | undefined, now: number): boolean {
    if (!pkt) {
      this.firstAboveTime = 0;
      return false;
    }
    const sojourn = now - (pkt.enqueuedAt ?? now);
    // Below target, or too little left queued to be a standing queue (RFC 8289: one MTU).
    if (sojourn < this.config.target || this.fifo.length === 0) {
      this.firstAboveTime = 0;
      return false;
    }
    if (this.firstAboveTime === 0) {
      this.firstAboveTime = now + this.config.interval;
      return false;
    }
    return now >= this.firstAboveTime;
  }
}

export function codelFor(capacity: number): Codel {
  return new Codel({ capacity, ...CODEL_DEFAULTS });
}
