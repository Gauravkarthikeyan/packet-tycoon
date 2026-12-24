import { evaluate, LEVELS, startLevel, type Level, type RedSettings, type Result } from "./game/levels";
import { loadBest, recordStars } from "./game/progress";
import { packetAt, queueLayout } from "./layout";
import { draw, History } from "./render";
import { Network } from "./sim/network";
import { DropTail } from "./sim/queue";
import { codelFor } from "./sim/codel";
import { Red, redFor } from "./sim/red";
import "./style.css";

const canvas = document.querySelector<HTMLCanvasElement>("#game")!;
const ctx = canvas.getContext("2d")!;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const controls = {
  buffer: $<HTMLInputElement>("buffer"),
  flows: $<HTMLInputElement>("flows"),
  speed: $<HTMLInputElement>("speed"),
};
const modeSelect = $<HTMLSelectElement>("mode");
const queueSelect = $<HTMLSelectElement>("queue");
const hud = $("hud");
const overlay = {
  root: $("overlay"),
  title: $("overlay-title"),
  body: $("overlay-body"),
  actions: $("overlay-actions"),
};

/** Sandbox runs forever; a level goes brief -> playing -> done. */
type Phase = "sandbox" | "brief" | "playing" | "done";

let net: Network;
let hist: History;
let level: Level | undefined;
let phase: Phase = "sandbox";
/** The RED settings the player last chose, per level, kept across "Try again". */
const tuned = new Map<number, RedSettings>();

let best = loadBest();

function fillModeSelect(): void {
  const selected = modeSelect.value || "sandbox";
  modeSelect.replaceChildren(new Option("sandbox", "sandbox"));
  for (const l of LEVELS) {
    const stars = best[l.id] ? ` ${"★".repeat(best[l.id]!)}` : "";
    modeSelect.add(new Option(`level ${l.id} · ${l.title}${stars}`, String(l.id)));
  }
  modeSelect.value = selected;
}
fillModeSelect();

/**
 * Smarter queues are rewards: RED does automatically what level 2 teaches by
 * hand, and CoDel is what you get for tuning RED in level 4 (it needs no tuning).
 */
const QUEUE_UNLOCKS = [
  ["red", "RED", 2],
  ["codel", "CoDel", 4],
] as const;

function updateQueueLock(): void {
  for (const [value, name, level] of QUEUE_UNLOCKS) {
    const option = queueSelect.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!;
    const unlocked = (best[level] ?? 0) > 0;
    option.disabled = !unlocked;
    option.textContent = unlocked ? name : `${name} (win level ${level})`;
    if (!unlocked && queueSelect.value === value) queueSelect.value = "droptail";
  }
}
updateQueueLock();

function reset(): void {
  level = LEVELS.find((l) => String(l.id) === modeSelect.value);
  if (level) {
    net = startLevel(level, level.red && (tuned.get(level.id) ?? level.red));
    controls.speed.value = String(level.speed);
    phase = "brief";
    showBrief(level);
  } else {
    net = new Network({
      rate: 1000,
      propDelay: 20,
      ackDelay: 20,
      queue: sandboxQueue(queueSelect.value, Number(controls.buffer.value)),
      flows: Number(controls.flows.value),
    });
    phase = "sandbox";
    overlay.root.hidden = true;
  }
  hist = new History(net.senders.length);
  hud.hidden = !level;
  document.querySelectorAll<HTMLElement>(".sandbox-only").forEach((el) => {
    el.setAttribute("aria-disabled", String(Boolean(level)));
    el.querySelector<HTMLInputElement | HTMLSelectElement>("input, select")!.disabled = Boolean(level);
  });
  for (const [k, el] of Object.entries(controls)) $(`${k}-value`).textContent = el.value;
}

function sandboxQueue(kind: string, buffer: number) {
  if (kind === "red") return redFor(buffer);
  if (kind === "codel") return codelFor(buffer);
  return new DropTail(buffer);
}

function showOverlay(title: string, body: string | Node, actions: [string, () => void][]): void {
  overlay.title.textContent = title;
  overlay.body.replaceChildren(typeof body === "string" ? Object.assign(document.createElement("p"), { textContent: body }) : body);
  overlay.actions.replaceChildren(
    ...actions.map(([label, onClick], i) => {
      const b = document.createElement("button");
      b.textContent = label;
      if (i === 0) b.className = "primary";
      b.addEventListener("click", onClick);
      return b;
    }),
  );
  overlay.root.hidden = false;
  (overlay.actions.firstElementChild as HTMLElement | null)?.focus();
}

function showBrief(l: Level): void {
  const g = l.goal;
  const who = g.flow === undefined ? "packets" : "the call's packets";
  const loss = g.maxLoss === undefined ? "" : `, at most ${g.maxLoss * 100} % of them lost,`;
  const goal = `Goal: 95 % of ${who} wait ≤ ${g.maxP95Delay} ms${loss} and the link stays ≥ ${g.minUtilization * 100} % busy, for ${l.durationMs / 1000} simulated seconds.`;
  const body = document.createDocumentFragment();
  body.append(Object.assign(document.createElement("p"), { textContent: `${l.brief} ${goal}` }));
  if (l.red) body.append(redTuner(l, l.red));
  showOverlay(`Level ${l.id}: ${l.title}`, body, [
    [
      "Start",
      () => {
        // Rebuilt so the run uses the settings chosen on this card.
        if (l.red) net = startLevel(l, tuned.get(l.id) ?? l.red);
        hist = new History(net.senders.length);
        overlay.root.hidden = true;
        phase = "playing";
      },
    ],
  ]);
}

/** Three sliders for RED's knobs. The thresholds push each other so min < max always holds. */
function redTuner(l: Level, start: RedSettings): HTMLFieldSetElement {
  const s = { ...(tuned.get(l.id) ?? start) };
  const box = document.createElement("fieldset");
  box.className = "tune";
  box.append(Object.assign(document.createElement("legend"), { textContent: "RED settings" }));
  const slider = (label: string, min: number, max: number, get: () => number, show: (v: number) => string) => {
    const row = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { type: "range", min: String(min), max: String(max) });
    const out = document.createElement("output");
    row.append(label, input, out);
    box.append(row);
    const sync = () => {
      input.value = String(get());
      out.textContent = show(get());
    };
    return { input, sync };
  };
  const pkts = (v: number) => `${v} pkt`;
  const lo = slider("start dropping at", 1, l.buffer - 1, () => s.minThreshold, pkts);
  const hi = slider("drop everything at", 2, l.buffer, () => s.maxThreshold, pkts);
  const p = slider("drop chance at the top", 1, 20, () => Math.round(s.maxP * 100), (v) => `${v} %`);
  const syncAll = () => {
    for (const x of [lo, hi, p]) x.sync();
    tuned.set(l.id, { ...s });
  };
  lo.input.addEventListener("input", () => {
    s.minThreshold = Number(lo.input.value);
    s.maxThreshold = Math.max(s.maxThreshold, s.minThreshold + 1);
    syncAll();
  });
  hi.input.addEventListener("input", () => {
    s.maxThreshold = Number(hi.input.value);
    s.minThreshold = Math.min(s.minThreshold, s.maxThreshold - 1);
    syncAll();
  });
  p.input.addEventListener("input", () => {
    s.maxP = Number(p.input.value) / 100;
    syncAll();
  });
  syncAll();
  return box;
}

function showResult(l: Level, r: Result): void {
  const card = document.createDocumentFragment();
  const stars = document.createElement("div");
  stars.className = "stars";
  stars.setAttribute("aria-label", `${r.stars} of 3 stars`);
  stars.textContent = "★".repeat(r.stars) + "☆".repeat(3 - r.stars);
  const verdict = document.createElement("p");
  verdict.textContent = r.passed
    ? "The queue stayed short and the link stayed busy."
    : l.red
      ? r.p95Delay > l.goal.maxP95Delay
        ? "RED let the queue grow too long before it started dropping. Lower the thresholds."
        : "RED dropped so eagerly that the senders backed off and the link idled. Spread the ramp out, or lower the drop chance."
      : r.loss !== undefined && r.loss > l.goal.maxLoss!
      ? "You dropped the call's packets. A video call can't resend them, so drop the downloads' packets instead."
      : r.p95Delay > l.goal.maxP95Delay
      ? "Too much waiting. The queue grew past the line; drop a packet before it gets there."
      : "The link sat idle. Every drop halves a sender's window, so drop less often.";
  const table = document.createElement("table");
  const rows: [string, string][] = [
    [
      l.goal.flow === undefined ? "p95 queueing delay" : "call's p95 delay",
      `${r.p95Delay} ms (goal ≤ ${l.goal.maxP95Delay})`,
    ],
  ];
  if (r.loss !== undefined) {
    rows.push(["call's packets lost", `${(r.loss * 100).toFixed(1)} % (goal ≤ ${l.goal.maxLoss! * 100})`]);
  }
  rows.push(
    ["link utilisation", `${(r.utilization * 100).toFixed(1)} % (goal ≥ ${l.goal.minUtilization * 100})`],
    net.queue instanceof Red
      ? ["packets RED dropped early", String(net.queue.earlyDrops)]
      : ["packets you dropped", String(r.playerDrops)],
  );
  for (const [k, v] of rows) {
    table.insertRow().append(...[k, v].map((t) => Object.assign(document.createElement("td"), { textContent: t })));
  }
  card.append(stars, verdict, table);
  best = recordStars(best, l.id, r.stars);
  fillModeSelect();
  updateQueueLock();
  const next = LEVELS.find((x) => x.id === l.id + 1);
  const goNext: [string, () => void][] =
    r.passed && next
      ? [
          [
            "Next level",
            () => {
              modeSelect.value = String(next.id);
              reset();
            },
          ],
        ]
      : [];
  showOverlay(r.passed ? "Level complete" : "Not quite", card, [
    ...goNext,
    ["Try again", reset],
    [
      "Sandbox",
      () => {
        modeSelect.value = "sandbox";
        reset();
      },
    ],
  ]);
}

function updateHud(l: Level): void {
  // Same numbers the score screen will use, so the HUD never disagrees with it.
  const r = evaluate(net, l);
  const g = l.goal;
  const left = Math.max(0, (l.durationMs - net.now) / 1000);
  const item = (text: string, ok: boolean) => `<span class="${ok ? "ok" : "bad"}">${text}</span>`;
  hud.innerHTML =
    `<span>${left.toFixed(1)} s left</span>` +
    item(`${g.flow === undefined ? "" : "call "}p95 ${r.p95Delay} ms`, r.p95Delay <= g.maxP95Delay) +
    (r.loss === undefined ? "" : item(`loss ${(r.loss * 100).toFixed(1)} %`, r.loss <= g.maxLoss!)) +
    item(`util ${(r.utilization * 100).toFixed(0)} %`, r.utilization >= g.minUtilization);
}

function resize(): void {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
}

function frame(): void {
  if (phase === "sandbox" || phase === "playing") {
    const ticks = Number(controls.speed.value);
    // Never run past the end of a level, so the score covers exactly its duration.
    const n = level ? Math.min(ticks, level.durationMs - net.now) : ticks;
    net.run(n);
    hist.sample(net);
  }
  if (level) {
    updateHud(level);
    if (phase === "playing" && net.now >= level.durationMs) {
      phase = "done";
      showResult(level, evaluate(net, level));
    }
  }
  // At 1000 packets/s, one queued packet is one millisecond of waiting.
  const goal = level && { packets: level.goal.maxP95Delay, label: `${level.goal.maxP95Delay} ms` };
  draw(ctx, net, hist, goal);
  requestAnimationFrame(frame);
}

modeSelect.addEventListener("change", reset);
controls.buffer.addEventListener("input", reset);
controls.flows.addEventListener("input", reset);
queueSelect.addEventListener("change", reset);
controls.speed.addEventListener("input", () => {
  $("speed-value").textContent = controls.speed.value;
});
$("reset").addEventListener("click", reset);
window.addEventListener("resize", resize);

// Click (or tap) a packet in the queue to drop it.
canvas.addEventListener("pointerdown", (e) => {
  if (phase !== "sandbox" && phase !== "playing") return;
  if (level?.red) return; // RED's level: the algorithm drops, not you
  const rect = canvas.getBoundingClientRect();
  const layout = queueLayout(rect.height, net.queue.capacity);
  const index = packetAt(layout, net.queue.length, e.clientX - rect.left, e.clientY - rect.top);
  if (index !== undefined) net.dropAt(index);
});

resize();
reset();
requestAnimationFrame(frame);
