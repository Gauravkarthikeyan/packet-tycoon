# packet-tycoon

**A browser game where you are the router.**

Everyone on the internet is sending you packets. Your buffer is tiny. The senders
aren't scripted bots — they run real (simplified) TCP congestion control, so
every packet you drop changes how they behave. Drop too few and your queue turns
into a 200 ms latency swamp. Drop too many and the link sits idle while
everybody backs off at once.

I built this because I'd stared at the TCP sawtooth graph in textbooks a dozen
times and never really *felt* why it happens. Now I can cause it on purpose.

![packet-tycoon sandbox: router queue on the left, cwnd sawtooth per flow and queue length on the right](docs/screenshot.png)

> **Status:** the sandbox and three levels are playable: click packets in the queue
> to drop them. More levels and unlockable queue algorithms (RED, CoDel, fair
> queueing) are next.

## Level 1: Keep it under 50 ms

Someone gave the router a 200-packet buffer. Left alone, a single Reno sender
fills it and the 95th-percentile wait climbs past 150 ms. Your job is to click
packets out of the queue so that 95 % of packets wait at most 50 ms, while the
link stays at least 90 % busy.

![Level 1 score screen: two stars, p95 delay 41 ms, utilisation 98 %, 11 packets dropped by hand, with the cwnd sawtooth behind it](docs/level1.png)

Each click is a loss signal, so the sender halves its window and the queue
drains. Click too often and the link goes idle. Click too late and the tail
delay blows the goal. With one Reno flow you can't beat the buffer-size
trade-off from the table below, only hug it: passing means a p95 somewhere
between about 36 and 50 ms, and the stars reward getting close to 40.

## What you're looking at

- **Left — your queue.** Every block is a packet, coloured by the flow that sent it
  (faded = retransmission). The bottom of the stack leaves next.
- **Top chart — each sender's congestion window (`cwnd`).** It's how many
  packets the sender allows itself to have in flight. Watch it double during slow
  start, then climb one packet per round trip, then get cut in half every time
  your queue overflows: the famous sawtooth.
- **Bottom chart — queue length.** When it sits near the top, every packet is
  waiting in line. That waiting *is* latency.

## Level 2: One at a time

Four senders, a 120-packet buffer, and a stricter goal: p95 wait ≤ 30 ms with
the link ≥ 96 % busy. The obvious move from level 1 (keep the queue under a
line) fails here. I wrote little scripted players to balance the level, and
they showed why:

| Strategy | p95 queueing delay | Link utilisation | Drops | Timeouts |
|---|---:|---:|---:|---:|
| do nothing | 119 ms | 99.5 % | 150 | 2 |
| drop everything above 30 | 30 ms | 93.9 % | 196 | 0 |
| one drop per RTT, newest packet | 30 ms | 98.2 % | 153 | 1 |
| one drop per RTT, biggest flow | 31 ms | 97.7 % | 148 | 3 |
| one drop per RTT, oldest packet | 29 ms | 98.2 % | 116 | 0 |

Clipping the queue at a line drops a burst, the burst hits several flows, and
they all halve their windows in the same round trip. That's global
synchronisation, and the link goes quiet. Spacing drops one round trip apart
gets about 4 % more throughput at the same delay.

I expected *which* flow you punish to matter most, but it barely does. Pacing
is what matters. Dropping the **oldest** packet is best: same throughput with
37 fewer drops and no timeouts, because the sender learns about the loss a
whole queue's worth of waiting earlier. It's also one of the reasons CoDel drops
from the head of the queue.

## Level 3: Don't drop the call

Two bulk downloads and a video call share a 200-packet buffer. The call is a
new kind of sender: it sends a steady 100 packets per second and never slows
down, because a video call can't wait. It never retransmits either: a frame
that arrives late is as useless as one that never arrives. The goal is about the call
alone: 95 % of its packets within 40 ms, at most 1 % of them lost, while the
link stays at least 92 % busy.

| Strategy | Call p95 delay | Call packets lost | Link utilisation | Your drops |
|---|---:|---:|---:|---:|
| do nothing | 197 ms | 0.0 % | 99.5 % | 0 |
| drop everything above 35 | 35 ms | 3.1 % | 95.2 % | 169 |
| drop downloads above 35 | 35 ms | 0.0 % | 94.5 % | 113 |
| one drop per RTT, oldest download packet | 34 ms | 0.0 % | 98.0 % | 54 |

Doing nothing is the bufferbloat story from level 1, told from the victim's
side. The call uses a tenth of the link and does nothing to grow the queue, yet
its packets sit behind the downloads' and the slowest 5 % wait 197 ms or more. Clipping the
queue fixes the delay but shoots the call: it loses 3 % of its packets, and
unlike the downloads it has no way to recover them. Dropping only download
packets saves the call, and pacing those drops (level 2's lesson) does it with
less than half the clicks.

On the cwnd chart the call doesn't have a window, so it's drawn as rate × RTT:
the packets it has in flight. That green line climbing while the queue fills is
what lag looks like.

## RED, and how I broke it

[RED](https://en.wikipedia.org/wiki/Random_early_detection) (Floyd & Jacobson,
1993) is level 2's lesson as an algorithm: instead of waiting for the buffer to
overflow and dropping a burst, it drops single arrivals at random as the
*average* queue length grows, so flows get hit at different moments. It'll
unlock as a power-up; the queue itself is in [`src/sim/red.ts`](src/sim/red.ts).

| Queue | p95 queueing delay | Link utilisation | Drops |
|---|---:|---:|---:|
| drop-tail | 119 ms | 99.5 % | 150 |
| RED 15–45, w = 0.02 | 28 ms | 97.3 % | 218 |
| RED 15–45, w = 0.002, no idle correction | 119 ms | 1.9 % | 225 |
| RED 15–45, w = 0.002 | 31 ms | 97.7 % | 315 |

Same four flows and the same 120-packet buffer as level 2. RED cuts the tail
delay by 4× for a 2-point utilisation cost, with no clicking.

The third row is my first version. I skipped RED's idle-time correction because
it looked like a detail, and the link went to **1.9 % utilisation**. With the
paper's small averaging weight, the average lags far behind the real queue. A
slow-start burst pushes it over the max threshold, and RED starts dropping
*every* arrival. The senders back off into timeouts, so arrivals stop. The
average only updates on arrivals, so it stays high, and the next lonely
retransmission gets dropped too. The link sat idle for 19 of 20 seconds. The
correction decays the average for the time the queue sat empty, and it's in
the paper for exactly this reason. Then I had two more bugs in my version of it:
the link polls the empty queue every tick and kept re-stamping the idle start,
and an early-dropped arrival switched the correction off. There's a regression
test for all of it now.

## Level 4: Let the algorithm do it

The reward for level 2 is RED, and level 4 is where you stop clicking. Eight
senders share a 300-packet buffer, and RED does the dropping. Whoever set it up
was scared of drops: it only starts at 150 packets, so the slowest 5 % of
packets wait 177 ms. You get three knobs before the run and nothing during it:
where RED starts dropping, where it drops everything, and how likely a drop is
at the top of that ramp. Goal: 95 % of packets within 30 ms, with the link at
least 97 % busy.

![Level 4's brief card with three sliders: start dropping at 5 packets, drop everything at 25, drop chance 2 %](docs/level4.png)

I swept the knobs before picking the goal (8 flows, 300-packet buffer, 20 s,
same sim as the game):

| Start dropping | Drop everything | Drop chance at the top | p95 delay | Link utilisation |
|---:|---:|---:|---:|---:|
| 150 | 300 | 2 % | 177 ms | 99.4 % |
| 30 | 90 | 2 % | 59 ms | 99.3 % |
| 10 | 30 | 2 % | 29 ms | 98.8 % |
| 10 | 50 | 10 % | 25 ms | 97.8 % |
| **5** | **25** | **2 %** | **24 ms** | **98.6 %** |
| 10 | 20 | 10 % | 19 ms | 90.2 % |
| 5 | 10 | 10 % | 12 ms | 83.6 % |

The trap is the bottom of the table. Lower thresholds always mean less delay,
so it's tempting to slam them down, but with eight flows every early drop
halves somebody's window, and at 5-10 packets with a 10 % drop chance they
spend so long backing off that the link is idle one millisecond in six. The
pass band is narrow: a low ramp and a gentle drop chance. Three stars
(p95 ≤ 24 ms at ≥ 97 %) means finding that corner. 5 to 25 at 2 % does it: those
are the settings in the screenshot, and played in the browser they gave 24 ms,
98.6 % and 549 early drops.

## CoDel: the one you don't tune

Win level 4 and the sandbox gets [CoDel](https://www.rfc-editor.org/rfc/rfc8289)
(Nichols and Jacobson). Level 4 is the argument for it: RED works, but only
once someone has found the right thresholds for that buffer and that traffic.
CoDel ignores queue length altogether. It times every packet from arrival to
departure, and only when even the quickest wait stays above 5 ms for a whole
100 ms does it drop, at the head of the queue, then again after
100/√2 ms, 100/√3 ms and so on until the queue gives in. Head drop is level 2's
finding again: the sender hears about the oldest packet's loss soonest.

Same link and senders, 20 s each, CoDel at the RFC's defaults, RED at the
settings that win level 4 (5 to 25 packets, 2 %):

| Flows | Buffer | Drop-tail p95 / util | RED 5-25 p95 / util | CoDel p95 / util |
|---:|---:|---:|---:|---:|
| 1 | 120 | 114 ms / 98.9 % | 9 ms / 84.2 % | 6 ms / 83.9 % |
| 4 | 120 | 119 ms / 99.5 % | 18 ms / 94.4 % | 19 ms / 97.5 % |
| 4 | 300 | 298 ms / 99.5 % | 18 ms / 94.4 % | 18 ms / 98.4 % |
| 8 | 120 | 119 ms / 97.5 % | 24 ms / 98.6 % | 28 ms / 98.3 % |
| 8 | 300 | 299 ms / 99.7 % | 24 ms / 98.6 % | 27 ms / 98.9 % |

Tuned for eight flows, RED loses five points of utilisation at four. CoDel
never saw any of these setups and stays within a few milliseconds of the best
everywhere. The buffer size barely matters to it, which is the whole idea.
Where it struggles is a single Reno flow: a 5 ms target is far below this
link's 40 ms round trip, so one sender's sawtooth keeps dipping below full
speed. That's a known trade-off, and part of why fq_codel pairs it with
per-flow queues.

## Things I found playing with it

Single Reno flow, 1000 packets/s bottleneck, 40 ms round trip, so the
bandwidth-delay product (BDP) is **40 packets**. 30 simulated seconds each:

| Router buffer | Link utilisation | Avg. queueing delay |
|---:|---:|---:|
| 10 packets | 48.5 % | 1.9 ms |
| **40 packets (= BDP)** | **98.0 %** | 22 ms |
| 200 packets | 99.3 % | 125 ms |
| 2000 packets | 99.4 % | 134 ms |

That table is the whole buffer-sizing debate in four rows:

- **Below the BDP**, the link goes idle after every loss, while the halved window refills.
- **Around the BDP** you get almost full throughput with modest delay. This is the
  classic "buffer = bandwidth × RTT" rule of thumb.
- **Past that, a bigger buffer buys you basically nothing but latency.** That's
  [bufferbloat](https://en.wikipedia.org/wiki/Bufferbloat), and it's why your video
  call stutters when someone starts a big download.

With 3+ flows sharing a small drop-tail buffer you can also see **global
synchronisation**: one overflow drops packets from *every* flow at once, so they
all halve together and the link briefly goes quiet. That's one of the original
motivations for RED.

### More flows than the pipe can hold

Same link, a 40-packet buffer, more and more senders:

| Flows | Link utilisation | Avg. queueing delay | Jain fairness | Drops | Timeouts |
|---:|---:|---:|---:|---:|---:|
| 1 | 98.0 % | 22 ms | 1.000 | 11 | 0 |
| 2 | 95.1 % | 22 ms | 0.999 | 88 | 0 |
| 4 | 95.2 % | 24 ms | 0.997 | 220 | 0 |
| 8 | 97.0 % | 25 ms | 0.992 | 497 | 0 |
| 16 | 97.1 % | 25 ms | 0.974 | 1190 | 82 |
| 32 | 95.2 % | 25 ms | 0.911 | 2773 | 1518 |

Up to 8 flows nothing dramatic happens. Then the timeouts column explodes.
The pipe plus the buffer hold about 80 packets, so 32 flows get roughly 2–3
packets of window each. Fast retransmit needs **three duplicate ACKs**, which
needs at least four packets in flight. With fewer, a single loss can't be
detected quickly, so the sender sits out a whole retransmission timeout (200 ms
minimum, five round trips here). Whoever times out falls behind, and fairness
starts to slip. Robert Morris described this many-flows regime in "TCP Behavior
with Many Flows" (1997), and it was fun to watch it show up in a sim without me
building anything for it.

Both tables come straight out of `npm run experiments`
([`scripts/experiments.ts`](scripts/experiments.ts)). The sim is deterministic,
so you'll get the same numbers.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/topology-dark.svg">
  <img alt="Four NewReno senders feed one router queue (you). It drains over a 1000 packets/s, 20 ms bottleneck link to the receivers, whose ACKs come back on a path that is never congested." src="docs/topology-light.svg" width="880">
</picture>

- **Deterministic 1 ms ticks.** The renderer just runs N ticks per animation
  frame, so "game speed" is a slider and the whole simulation is unit-testable.
- **No event heap.** Every path has a constant delay, so packets on it arrive in
  the order they were sent. Each in-flight path is just a FIFO.
- **NewReno senders** ([`src/sim/cc/reno.ts`](src/sim/cc/reno.ts)): slow start,
  congestion avoidance, fast retransmit on 3 duplicate ACKs, fast recovery with
  partial-ACK retransmits, and an RFC 6298 RTO estimator with exponential backoff.
- **Receivers** send cumulative ACKs and buffer out-of-order packets, so one lost
  packet produces the duplicate ACKs that trigger fast retransmit.
- **Queue disciplines** implement one small interface (`enqueue` / `dequeue`), so
  RED, CoDel and fair queueing will plug in as "power-ups".

The full reasoning is in [DESIGN.md](DESIGN.md).

## Run it

```sh
npm install
npm run dev     # play
npm test        # 45 tests: unit, end-to-end behaviour, and that the levels are winnable
npm run experiments   # regenerate every table in this README
```

## Limitations

- Whole-packet sequence numbers, no SACK, no delayed ACKs, and no window
  inflation during fast recovery. After a burst of losses, a sender goes quiet and
  repairs **one hole per round trip** (that's real NewReno behaviour, and you can
  see the long flat stretches in the screenshot). That's also why utilisation
  with a tiny buffer is lower than the textbook ~75 %.
- All flows have the same RTT. Mixed RTTs (and the unfairness they cause) are on
  the roadmap.

## Roadmap

- [x] Simulation core: queue, link, receivers, NewReno, metrics
- [x] Sandbox with live charts
- [x] Click packets to drop them; level system with goals, stars and a score screen
- [x] Level 2: four flows, pace your drops
- [x] Level 3: a video call (constant-bit-rate sender) that needs low delay and no loss
- [x] Level 4: tune RED's thresholds instead of clicking
- [ ] More levels (a bursty download, mixed RTTs)
- [x] RED queue discipline (sim + tests)
- [x] RED and CoDel as unlockable queues in the sandbox
- [ ] Fair queueing (fq_codel), and a level built around it
- [ ] More senders: CUBIC, BBR-lite (good luck taming that one)
- [ ] Mixed RTTs, bursty "Windows Update" traffic, a latency-sensitive video-call flow

## License

MIT
