import { plannedLab, type ExplodedLabModel, type LayerId } from "../../lib/exploded-lab";
import { drawLab, drawPrint, fine, INK, PAPER, pen, type Frame, type Point, type Style, type Vec } from "./draw";

/** The angle the lab is first seen from. */
const YAW = 0.72;

/** `played` runs once from 0 to 1, `open` is 1 while the pointer is near, and `lit` is 1 for the part that is picked. */
export type Moment = { played: number; open: number; lit: number[] };
/** Draws one frame. Where parts can be picked, it returns where each one is, in CSS pixels. */
export type DrawScene = (
  g: CanvasRenderingContext2D,
  width: number,
  height: number,
  moment: Moment,
) => Array<{ x: number; y: number; r: number }> | undefined | void;

export const LINE = INK.set;
export const BRIGHT = INK.active;
export const DARK = "#101213";
export const SHEET = "#24272a";

/** 0 before `from`, 1 after `to`, and smooth between them. */
export const ease = (value: number, from: number, to: number) => {
  const part = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return part * part * (3 - 2 * part);
};

type Side = (u: number, v: number) => Point;

/** A pen with the shapes these models share. */
export function tools(g: CanvasRenderingContext2D, scale: number, cx: number, cy: number, yaw = YAW) {
  const own = pen(g, yaw, scale, cx, cy);
  /** The front (2) or right (1) of a box, with `u` running from the reader's left. */
  const face = (side: 1 | 2, from: Vec, size: Vec): Side => {
    const p = own.onSide(side, from, size);
    return (u, v) => p(1 - u, v);
  };
  const rect = (p: Side, u: number, v: number, w: number, h: number, style: Style | null, fill: string | null = null) =>
    own.path([p(u, v), p(u + w, v), p(u + w, v + h), p(u, v + h)], style, fill);
  const stroke = (p: Side, from: Point, to: Point, style: Style) => own.path([p(...from), p(...to)], style, null, false);
  /** A flat panel lying at height `y`. */
  const flat = (x: number, y: number, z: number, a: number, d: number, style: Style | null, fill: string | null) =>
    own.path([own.at(x - a, y, z - d), own.at(x + a, y, z - d), own.at(x + a, y, z + d), own.at(x - a, y, z + d)], style, fill);
  return { ...own, face, rect, stroke, flat };
}

export function clear(g: CanvasRenderingContext2D, width: number, height: number) {
  g.clearRect(0, 0, width, height);
  g.globalAlpha = 1;
  g.lineJoin = "round";
  g.lineCap = "round";
}

/** The paper rides a short track into the model provider's machine. */
export const drawSent: DrawScene = (g, width, height, { played, open }) => {
  clear(g, width, height);
  const scale = Math.min((width - 8) / 5.6, (height - 16) / 4.5);
  const t = tools(g, scale, width / 2 + scale * 0.16, height / 2 + scale * 0.84);
  const { at, path, line, box, disc, cylinder, face, rect, stroke, flat } = t;
  const thin = fine(LINE);

  // The machine: feet, a cabinet, a front full of drives and a vented side.
  const rack: Vec = [0, 0.1, -1.55];
  const size: Vec = [1.02, 2.05, 0.85];
  for (const [x, z] of [
    [-0.85, -2.2],
    [0.85, -2.2],
    [-0.85, -0.88],
    [0.85, -0.88],
  ] as const)
    cylinder(x, 0, z, 0.09, 0.1, thin);
  box(rack, size, LINE);
  const top = rack[1] + size[1];
  flat(0, top, rack[2], 0.9, 0.73, thin, null);
  for (const x of [-0.45, 0.45]) {
    disc(x, top, rack[2], 0.36, thin, PAPER);
    disc(x, top, rack[2], 0.25, thin, null);
    disc(x, top, rack[2], 0.09, thin, "#44494d");
    for (let blade = 0; blade < 6; blade += 1) {
      const turn = (blade * Math.PI) / 3;
      line(
        [
          [x + Math.cos(turn) * 0.09, top, rack[2] + Math.sin(turn) * 0.09],
          [x + Math.cos(turn + 0.5) * 0.34, top, rack[2] + Math.sin(turn + 0.5) * 0.34],
        ],
        thin,
      );
    }
  }
  const front = face(2, rack, size);
  rect(front, 0.05, 0.03, 0.9, 0.94, thin);
  const arrived = ease(played, 0.55, 0.8);
  for (let unit = 0; unit < 5; unit += 1) {
    const v = 0.4 + unit * 0.112;
    rect(front, 0.09, v, 0.82, 0.092, LINE, DARK);
    for (let bay = 0; bay < 6; bay += 1) {
      rect(front, 0.12 + bay * 0.088, v + 0.016, 0.072, 0.06, thin, PAPER);
      stroke(front, [0.135 + bay * 0.088, v + 0.032], [0.165 + bay * 0.088, v + 0.032], thin);
    }
    for (const step of [0, 1, 2]) stroke(front, [0.68, v + 0.026 + step * 0.02], [0.78, v + 0.026 + step * 0.02], thin);
    // Status lights come on from the bottom once the page is in.
    const lit = arrived * 5 > unit + 0.5;
    [0.825, 0.865].forEach((u, light) =>
      rect(front, u, v + 0.032, 0.022, 0.028, null, lit && (light === 0 || unit % 2 === 0) ? "#f1f2f2" : "#44494d"),
    );
  }
  // A row of ports over the slot the page goes into.
  for (let port = 0; port < 8; port += 1) {
    rect(front, 0.1 + port * 0.078, 0.325, 0.056, 0.05, thin, DARK);
    stroke(front, [0.116 + port * 0.078, 0.328], [0.14 + port * 0.078, 0.328], LINE);
  }
  rect(front, 0.75, 0.325, 0.15, 0.05, thin);
  const slot = [front(0.07, 0.3), front(0.93, 0.3), front(0.93, 0.17), front(0.07, 0.17)];
  path(slot, BRIGHT, DARK);
  const side = face(1, rack, size);
  rect(side, 0.07, 0.05, 0.86, 0.9, thin);
  for (let slat = 0; slat < 9; slat += 1) {
    stroke(side, [0.18, 0.6 + slat * 0.032], [0.46, 0.6 + slat * 0.032], thin);
    stroke(side, [0.54, 0.6 + slat * 0.032], [0.82, 0.6 + slat * 0.032], thin);
  }
  rect(side, 0.18, 0.14, 0.64, 0.36, thin);
  stroke(side, [0.74, 0.26], [0.74, 0.38], { ...LINE, width: 2 });
  for (const u of [0.1, 0.9]) for (const v of [0.08, 0.92]) disc(...cornerOf(u, v, rack, size), 0.03, thin, "#33383c");

  // The track: two rails on legs, with rollers between them.
  const deck = 0.5;
  const from = 2.75;
  const to = -0.7;
  for (const z of [2.45, 0.9]) for (const x of [-0.72, 0.72]) cylinder(x, 0, z, 0.05, deck - 0.06, thin);
  box([-0.78, deck - 0.08, (from + to) / 2], [0.05, 0.08, (from - to) / 2], LINE);
  for (let z = to + 0.12; z < from; z += 0.24) {
    line(
      [
        [-0.73, deck - 0.03, z],
        [0.73, deck - 0.03, z],
      ],
      { ...LINE, width: 3.2 },
    );
    line(
      [
        [-0.73, deck - 0.03, z],
        [0.73, deck - 0.03, z],
      ],
      { stroke: "#33383c", width: 1.8, dash: [] },
    );
  }
  box([0.78, deck - 0.08, (from + to) / 2], [0.05, 0.08, (from - to) / 2], LINE);

  // The page, three sheets thick, its head already in the slot. Under the pointer the sheets part.
  const z = 1.5 - ease(played, 0.05, 0.6) * 1.2;
  const lift = 0.045 + open * 0.035;
  const page = 0.88;
  for (const sheet of [0, 1, 2]) {
    const y = deck + 0.03 + sheet * lift;
    const slip = (2 - sheet) * 0.03;
    const on = (x: number, along: number) => at(x * page + slip, y, z + along * page + slip);
    // Only what is in front of the machine, or in the slot, can be seen.
    g.save();
    g.beginPath();
    for (const shape of [[at(-2, y, to), at(2, y, to), at(2, y, from + 1), at(-2, y, from + 1)], slot]) {
      shape.forEach(([px, py], index) => (index ? g.lineTo(px, py) : g.moveTo(px, py)));
      g.closePath();
    }
    g.clip();
    path([on(-0.95, -1.25), on(0.95, -1.25), on(0.95, 1.25), on(-0.95, 1.25)], sheet === 2 ? BRIGHT : LINE, SHEET);
    if (sheet === 2) drawPrint(path, on, BRIGHT, "#a9afb3", false);
    g.restore();
  }
};

/** Where a point on the right-hand side of a box is, as x, y, z. */
function cornerOf(u: number, v: number, [x, y, z]: Vec, [a, b, d]: Vec): [number, number, number] {
  return [x + a, y + v * b, z + d - 2 * u * d];
}

/** An archive unit, its top drawer open on the four things the server keeps: the file card, the transcript, the logs and the report. */
export const drawKept: DrawScene = (g, width, height, { played, open }) => {
  clear(g, width, height);
  const scale = Math.min((width - 8) / 5.8, (height - 16) / 4.1);
  const t = tools(g, scale, width / 2, height / 2 + scale * 0.2);
  const { at, path, line, box, disc, face, rect, stroke, flat, farFirst } = t;
  const thin = fine(LINE);
  const etched: Style = { stroke: "#3d4246", width: 0.8, dash: [] };

  // The unit: a closed drawer on a plinth, under the open one.
  const deep = 0.5;
  const drawer: Vec = [0, 0, 0];
  const size: Vec = [2, deep, 2];
  const rim = deep;
  const floor = rim - 0.15;
  const inner = 1.88;
  box([0, -0.68, 0], [1.9, 0.08, 1.9], thin);
  const closed: Vec = [0, -0.6, 0];
  box(closed, [2, 0.56, 2], LINE);
  box(drawer, size, LINE);
  g.save();
  g.beginPath();
  [at(-inner, rim, -inner), at(inner, rim, -inner), at(inner, rim, inner), at(-inner, rim, inner)].forEach(([x, y], index) =>
    index ? g.lineTo(x, y) : g.moveTo(x, y),
  );
  g.closePath();
  g.clip();
  path([at(-inner, floor, -inner), at(inner, floor, -inner), at(inner, rim, -inner), at(-inner, rim, -inner)], LINE, "#202326");
  path([at(-inner, floor, -inner), at(-inner, floor, inner), at(-inner, rim, inner), at(-inner, rim, -inner)], LINE, "#191b1d");
  flat(0, floor, 0, inner, inner, LINE, "#17191b");
  for (let index = -3; index <= 3; index += 1) {
    line(
      [
        [index * 0.5, floor, -inner],
        [index * 0.5, floor, inner],
      ],
      etched,
    );
    line(
      [
        [-inner, floor, index * 0.5],
        [inner, floor, index * 0.5],
      ],
      etched,
    );
  }
  g.restore();
  flat(0, rim, 0, inner, inner, LINE, null);
  // Each front has a label over a pull, and each side a runner.
  for (const from of [closed, drawer]) {
    const tall: Vec = from === closed ? [2, 0.56, 2] : size;
    const front = face(2, from, tall);
    rect(front, 0.03, 0.1, 0.94, 0.8, thin);
    rect(front, 0.37, 0.54, 0.26, 0.26, LINE, SHEET);
    stroke(front, [0.4, 0.71], [0.54, 0.71], LINE);
    stroke(front, [0.4, 0.62], [0.59, 0.62], thin);
    rect(front, 0.41, 0.22, 0.18, 0.17, LINE, "#33383c");
    stroke(front, [0.43, 0.26], [0.57, 0.26], thin);
    for (const u of [0.06, 0.94]) for (const v of [0.24, 0.76]) stroke(front, [u - 0.004, v], [u + 0.004, v], { ...LINE, width: 2.2 });
    const side = face(1, from, tall);
    rect(side, 0.04, 0.34, 0.92, 0.28, thin, DARK);
    stroke(side, [0.06, 0.48], [0.94, 0.48], LINE);
    for (const u of [0.12, 0.38, 0.62, 0.88]) rect(side, u - 0.012, 0.4, 0.024, 0.16, thin, "#44494d");
  }

  const report = (y: number) => {
    const [x, z] = [0.95, -0.93];
    // A folder under three loose pages.
    box([x, y, z], [0.82, 0.07, 0.86], LINE);
    for (const sheet of [0, 1, 2])
      flat(x + (2 - sheet) * 0.03, y + 0.1 + sheet * 0.035, z + (2 - sheet) * 0.03, 0.74, 0.78, sheet === 2 ? BRIGHT : LINE, SHEET);
    const top = y + 0.17;
    const p = (a: number, b: number) => at(x + a, top, z + b);
    path([p(-0.6, -0.6), p(0.2, -0.6)], { ...BRIGHT, width: 2 }, null, false);
    path([p(-0.6, -0.46), p(0.45, -0.46)], thin, null, false);
    // A bar chart: the paper's result beside ours.
    path([p(-0.6, -0.3), p(-0.6, 0.3), p(0.1, 0.3)], LINE, null, false);
    [0.42, 0.36, 0.5, 0.46].forEach((tall, bar) =>
      path(
        [p(-0.53 + bar * 0.15, 0.3), p(-0.43 + bar * 0.15, 0.3), p(-0.43 + bar * 0.15, 0.3 - tall), p(-0.53 + bar * 0.15, 0.3 - tall)],
        thin,
        bar % 2 ? "#f1f2f2" : "#54585c",
      ),
    );
    [-0.25, -0.12, 0.01, 0.14].forEach((b, row) => path([p(0.22, b), p(row === 3 ? 0.42 : 0.6, b)], thin, null, false));
    for (const b of [0.46, 0.58]) path([p(-0.6, b), p(0.15, b)], thin, null, false);
    // The seal, with its ribbon.
    path([p(0.36, 0.5), p(0.3, 0.76), p(0.4, 0.68), p(0.52, 0.76), p(0.5, 0.5)], thin, "#33383c");
    disc(x + 0.42, top, z + 0.46, 0.17, BRIGHT, "#44494d");
    disc(x + 0.42, top, z + 0.46, 0.11, LINE, null);
  };
  const transcript = (y: number) => {
    const [x, z] = [-0.95, -0.95];
    // A thick bound book: covers, the edges of its pages, and rings along the spine.
    const a = 0.72;
    const d = 0.84;
    box([x, y, z], [a, 0.05, d], LINE);
    box([x, y + 0.05, z], [a - 0.05, 0.36, d - 0.05], thin, { fill: "#2a2d30" });
    for (const which of [1, 2] as const) {
      const p = face(which, [x, y + 0.05, z], [a - 0.05, 0.36, d - 0.05]);
      for (let leaf = 1; leaf < 7; leaf += 1) stroke(p, [0.02, leaf / 7], [0.98, leaf / 7], thin);
    }
    box([x, y + 0.41, z], [a, 0.05, d], BRIGHT, { lift: 6 });
    const top = y + 0.46;
    for (let ring = 0; ring < 9; ring += 1) {
      const along = z - 0.7 + ring * 0.175;
      disc(x - a + 0.1, top, along, 0.03, thin, DARK);
      line(
        [
          [x - a + 0.1, top, along],
          [x - a + 0.03, top + 0.07, along],
          [x - a, top, along],
        ],
        { ...LINE, width: 1.4 },
      );
    }
    // A speech mark for each side of the conversation.
    const p = (u: number, v: number) => at(x + u, top, z + v);
    path([p(-0.4, -0.55), p(0.3, -0.55), p(0.3, -0.18), p(-0.18, -0.18), p(-0.3, -0.04), p(-0.3, -0.18), p(-0.4, -0.18)], LINE, DARK);
    path([p(-0.2, 0.1), p(0.55, 0.1), p(0.55, 0.47), p(0.45, 0.47), p(0.45, 0.61), p(0.33, 0.47), p(-0.2, 0.47)], LINE, "#44494d");
    for (const v of [-0.43, -0.31]) path([p(-0.3, v), p(v < -0.4 ? 0.2 : 0, v)], thin, null, false);
    for (const v of [0.22, 0.34]) path([p(-0.1, v), p(v < 0.3 ? 0.45 : 0.2, v)], LINE, null, false);
  };
  const logs = (y: number) => {
    const [x, z] = [-0.93, 0.95];
    // Fan-folded printer paper: a dark listing between two punched edges.
    for (const fold of [0, 1, 2, 3]) box([x, y + fold * 0.055, z], [0.8, 0.035, 0.8], fold === 3 ? BRIGHT : LINE, { lift: fold * 2 });
    const top = y + 0.2;
    flat(x, top, z, 0.62, 0.72, thin, DARK);
    for (let hole = 0; hole < 8; hole += 1)
      for (const edge of [-0.71, 0.71]) disc(x + edge, top, z - 0.66 + hole * 0.19, 0.03, thin, PAPER);
    [0.5, 0.85, 0.65, 0.95, 0.4, 0.75, 0.55].forEach((long, row) => {
      const along = z - 0.56 + row * 0.175;
      line(
        [
          [x - 0.53, top, along - 0.035],
          [x - 0.48, top, along],
          [x - 0.53, top, along + 0.035],
        ],
        LINE,
      );
      line(
        [
          [x - 0.4, top, along],
          [x - 0.4 + long * 0.9, top, along],
        ],
        { ...LINE, stroke: row === 6 ? "#f1f2f2" : "#8d9499", width: 1.3 },
      );
    });
  };
  const card = (y: number) => {
    const [x, z] = [0.95, 0.95];
    // The file's card: a tab, its name, and its size.
    box([x, y, z], [0.78, 0.1, 0.6], LINE);
    path(
      [at(x - 0.7, y + 0.1, z - 0.6), at(x - 0.62, y + 0.1, z - 0.76), at(x - 0.05, y + 0.1, z - 0.76), at(x + 0.03, y + 0.1, z - 0.6)],
      BRIGHT,
      "#33383c",
    );
    flat(x, y + 0.1, z, 0.78, 0.6, BRIGHT, "#2c3033");
    const p = (u: number, v: number) => at(x + u, y + 0.1, z + v);
    path([p(-0.62, -0.42), p(-0.32, -0.42), p(-0.2, -0.28), p(-0.2, 0.32), p(-0.62, 0.32)], LINE, SHEET);
    path([p(-0.32, -0.42), p(-0.32, -0.28), p(-0.2, -0.28)], thin, null, false);
    for (const v of [-0.12, 0, 0.12]) path([p(-0.54, v), p(-0.28, v)], thin, null, false);
    path([p(-0.05, -0.3), p(0.6, -0.3)], { ...BRIGHT, width: 2 }, null, false);
    path([p(-0.05, -0.14), p(0.35, -0.14)], thin, null, false);
    path([p(-0.05, 0.12), p(0.6, 0.12), p(0.6, 0.26), p(-0.05, 0.26)], thin, DARK);
    path([p(-0.05, 0.12), p(0.32, 0.12), p(0.32, 0.26), p(-0.05, 0.26)], null, "#a9afb3");
  };
  // The near walls hide the foot of whatever stands behind them.
  g.save();
  g.beginPath();
  const [left, corner, right] = [at(-inner, rim, inner), at(inner, rim, inner), at(inner, rim, -inner)];
  [[left[0], 0] as const, left, corner, right, [right[0], 0] as const].forEach(([x, y], index) =>
    index ? g.lineTo(x, y) : g.moveTo(x, y),
  );
  g.clip();
  farFirst([
    { x: -0.95, z: -0.95, draw: transcript, turn: 1 },
    { x: 0.95, z: -0.93, draw: report, turn: 3 },
    { x: -0.93, z: 0.95, draw: logs, turn: 2 },
    { x: 0.95, z: 0.95, draw: card, turn: 0 },
  ]).forEach((item) => {
    // They land in the order of the list beside them, and rise a little under the pointer.
    const landed = ease(played, 0.05 + item.turn * 0.18, 0.4 + item.turn * 0.18);
    if (landed === 0) return;
    g.globalAlpha = landed;
    item.draw(floor + (1 - landed) * 0.38 + open * 0.16);
    g.globalAlpha = 1;
  });
  g.restore();
};

const GOING: LayerId[] = ["network", "system", "runs", "inputs", "image"];
const REMOVED: ExplodedLabModel = (() => {
  const lab = plannedLab(true);
  const run = { state: "set" as const, load: 0 };
  return {
    ...lab,
    layers: lab.layers.map((layer) => ({ ...layer, state: "removed" as const })),
    packages: 7,
    dataset: true,
    runs: [
      { key: "a", ...run },
      { key: "b", ...run },
    ],
    // Every part leaves its trace.
    illustration: true,
  };
})();

/** The lab from the top of the page, taken away from the lid down until only its outlines are left. */
export const drawDeleted: DrawScene = (g, width, height, { played, open }) => {
  const changing: Frame["changing"] = {};
  GOING.forEach((id, index) => {
    changing[id] = { state: "set", revealed: false, progress: ease(played, 0.1 + index * 0.16, 0.26 + index * 0.16) };
  });
  drawLab(g, width, height, REMOVED, { yaw: YAW, apart: 0.45 + open * 0.15, pulse: 0, selected: null, labOnly: true, changing });
};
