import type { ExplodedLabModel, LayerId, LayerState } from "../../lib/exploded-lab";

export type Point = readonly [number, number];
export type Vec = readonly [number, number, number];
export type Style = { stroke: string; width: number; dash: number[] };

/** Muted greys on the page's own charcoal: brightness is the only signal in the drawing. */
export const INK: Record<LayerState, Style> = {
  waiting: { stroke: "#6d7378", width: 1, dash: [4, 5] },
  removed: { stroke: "#6d7378", width: 1, dash: [2, 5] },
  set: { stroke: "#a9afb3", width: 1.1, dash: [] },
  active: { stroke: "#ffffff", width: 1.4, dash: [] },
  failed: { stroke: "#f0a196", width: 1.5, dash: [] },
};
export const PAPER = "#1a1c1e";
const SIDES = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
] as const;

export type Frame = {
  /** Turn around the vertical axis, in radians. */
  yaw: number;
  /** 0 is a closed box, 1 is fully apart. */
  apart: number;
  /** 0 to 1, a slow breath on the running machines. */
  pulse: number;
  selected: LayerId | null;
  /** Leaves the paper out, for a drawing of the lab alone. */
  labOnly?: boolean;
  /** Layers on their way from an earlier look to the model's: how they were, and how far along they are (0 to 1). */
  changing?: Partial<Record<LayerId, { state: LayerState; revealed: boolean; progress: number }>>;
};

/** Where each layer meets its label, in CSS pixels. */
export type Anchors = Record<LayerId, { x: number; y: number }>;

/** Projection and drawing helpers for one frame. */
export function pen(g: CanvasRenderingContext2D, yaw: number, scale: number, cx: number, cy: number) {
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const at = (x: number, y: number, z: number): Point => [
    cx + (x * cos - z * sin) * scale,
    cy + (x * sin + z * cos) * scale * 0.42 - y * scale,
  ];
  const path = (points: readonly Point[], style: Style | null, fill: string | null = null, closed = true) => {
    g.beginPath();
    points.forEach(([x, y], index) => (index ? g.lineTo(x, y) : g.moveTo(x, y)));
    if (closed) g.closePath();
    if (fill) {
      g.fillStyle = fill;
      g.fill();
    }
    if (!style) return;
    g.strokeStyle = style.stroke;
    g.lineWidth = style.width;
    g.setLineDash(style.dash);
    g.stroke();
    g.setLineDash([]);
  };
  const line = (points: readonly Vec[], style: Style) =>
    path(
      points.map(([x, y, z]) => at(x, y, z)),
      style,
      null,
      false,
    );
  /** Light comes from the upper left: tops are palest, right-hand sides darkest. */
  const tone = (nx: number, nz: number, lift: number) => {
    const shade = 23 + 9 * (0.5 - 0.5 * (nx * cos - nz * sin)) + lift;
    return `rgb(${shade} ${shade + 2} ${shade + 4})`;
  };
  const facing = (side: number) => SIDES[side]![0] * sin + SIDES[side]![1] * cos > 0.02;
  /** A point on one side of a box: `u` runs along it and `v` up it, both 0 to 1. */
  const onSide =
    (side: number, [x, y, z]: Vec, [a, b, d]: Vec) =>
    (u: number, v: number): Point => {
      const [nx, nz] = SIDES[side]!;
      const along = 2 * u - 1;
      return at(x + nx * a - nz * along * a, y + v * b, z + nz * d + nx * along * d);
    };
  /** A box: half-width, height, half-depth, standing on `y`. `fill` null shades it by its sides. */
  const box = (from: Vec, size: Vec, style: Style, options: { fill?: string; lift?: number } = {}) => {
    const { fill, lift = 0 } = options;
    SIDES.forEach(([nx, nz], side) => {
      if (!facing(side)) return;
      const p = onSide(side, from, size);
      path([p(0, 0), p(1, 0), p(1, 1), p(0, 1)], style, fill ?? tone(nx, nz, lift));
    });
    const [x, y, z] = from;
    const [a, b, d] = size;
    const top = `rgb(${38 + lift} ${41 + lift} ${44 + lift})`;
    path([at(x - a, y + b, z - d), at(x + a, y + b, z - d), at(x + a, y + b, z + d), at(x - a, y + b, z + d)], style, fill ?? top);
  };
  const disc = (x: number, y: number, z: number, r: number, style: Style | null, fill: string | null, from = 0, to = Math.PI * 2) => {
    const [px, py] = at(x, y, z);
    g.beginPath();
    g.ellipse(px, py, r * scale, r * scale * 0.42, 0, from, to);
    if (fill) {
      g.fillStyle = fill;
      g.fill();
    }
    if (!style) return;
    g.strokeStyle = style.stroke;
    g.lineWidth = style.width;
    g.setLineDash(style.dash);
    g.stroke();
    g.setLineDash([]);
  };
  const cylinder = (x: number, y: number, z: number, r: number, h: number, style: Style, lift = 0) => {
    const [px, py] = at(x, y, z);
    const top = at(x, y + h, z)[1];
    const w = r * scale;
    g.beginPath();
    g.ellipse(px, py, w, w * 0.42, 0, 0, Math.PI);
    g.lineTo(px - w, top);
    g.lineTo(px + w, top);
    g.closePath();
    const shade = 28 + lift;
    g.fillStyle = `rgb(${shade} ${shade + 2} ${shade + 4})`;
    g.fill();
    disc(x, y, z, r, style, null, 0, Math.PI);
    path(
      [at(x, y, z), at(x, y + h, z)].map(([, py2]) => [px - w, py2] as const),
      style,
      null,
      false,
    );
    path(
      [at(x, y, z), at(x, y + h, z)].map(([, py2]) => [px + w, py2] as const),
      style,
      null,
      false,
    );
    disc(x, y + h, z, r, style, `rgb(${40 + lift} ${43 + lift} ${46 + lift})`);
  };
  const farFirst = <T extends { x: number; z: number }>(items: T[]) =>
    [...items].sort((a, b) => a.x * sin + a.z * cos - (b.x * sin + b.z * cos));
  return { at, path, line, box, disc, cylinder, onSide, facing, farFirst };
}

/** The thinner pencil for a part's own details: a faint trace once the part is only an outline. */
export const fine = (style: Style): Style => ({
  stroke: style.dash.length ? "#484d51" : style.stroke === "#ffffff" ? "#c9cdd0" : "#70777c",
  width: 0.8,
  dash: [],
});

/** What is printed on a paper: a title, two columns, a figure and the table that holds the number. */
export function drawPrint(
  path: ReturnType<typeof pen>["path"],
  sheet: (x: number, z: number) => Point,
  paper: Style,
  faintStroke: string,
  sealed: boolean,
) {
  const thin = { ...paper, width: 0.9 };
  const faint = { ...thin, stroke: faintStroke };
  const rule = (z: number, from: number, to: number, pencil: Style = thin) => path([sheet(from, z), sheet(to, z)], pencil, null, false);
  rule(-1.02, -0.6, 0.6, { ...paper, width: 2.2 });
  rule(-0.86, -0.3, 0.3);
  for (let row = 0; row < 5; row += 1) {
    rule(-0.64 + row * 0.11, -0.75, row === 4 ? -0.3 : -0.08, faint);
    rule(-0.64 + row * 0.11, 0.08, row === 3 ? 0.55 : 0.75, faint);
  }
  path([sheet(0.1, 0.02), sheet(0.75, 0.02), sheet(0.75, 0.5), sheet(0.1, 0.5)], faint);
  path([sheet(0.17, 0.42), sheet(0.32, 0.26), sheet(0.45, 0.32), sheet(0.68, 0.1)], thin, null, false);
  for (let row = 0; row < 4; row += 1) rule(0.06 + row * 0.13, -0.75, row === 3 ? -0.4 : -0.08, faint);
  for (const z of [0.64, 1.08]) rule(z, -0.75, 0.75);
  rule(0.76, -0.75, 0.75, faint);
  path([sheet(-0.2, 0.82), sheet(0.7, 0.82), sheet(0.7, 1.03), sheet(-0.2, 1.03)], paper, sealed ? paper.stroke : null);
  rule(0.92, -0.7, -0.32, faint);
}

const CORNERS = [
  { x: 1.8, z: 1.8 },
  { x: -1.8, z: 1.8 },
  { x: 1.8, z: -1.8 },
  { x: -1.8, z: -1.8 },
];

/**
 * Draws the lab bottom layer first, so nearer plates cover the ones behind them.
 * A layer no event has confirmed is only its dashed outline; its parts are drawn
 * once it is real (or in an illustration, which describes no particular study).
 */
export function drawLab(g: CanvasRenderingContext2D, width: number, height: number, model: ExplodedLabModel, frame: Frame): Anchors {
  const { yaw, apart, pulse, selected } = frame;
  const gap = 0.34 + apart * 1.12;
  const level = (index: number) => index * gap + (index ? 0.1 : 0);
  const paperAt = level(4) + 1.12 + apart * 0.4;
  // The box is about 5.7 units wide at any turn; the scale eases in as it closes.
  const highest = frame.labOnly ? level(4) + 0.75 : paperAt;
  const scale = Math.min((height - 20) / (highest + 2.3), (width - 12) / 5.7, 104);
  const own = pen(g, yaw, scale, width / 2, height / 2 + (highest * scale) / 2);
  const { at, path, line, disc, cylinder, onSide, facing, farFirst } = own;
  /** A part that is only an outline is not shaded. */
  const box: typeof own.box = (from, size, style, options) =>
    own.box(from, size, style, style.dash.length && !options?.fill ? { fill: PAPER } : options);

  /** The layer being drawn as it was, underneath its new look. */
  let before: { id: LayerId; state: LayerState; revealed: boolean } | null = null;
  const stateOf = (id: LayerId) => (before?.id === id ? before.state : model.layers.find((layer) => layer.id === id)!.state);
  /** Draws a layer; one that is changing fades from its old look to the new one. */
  const show = (id: LayerId, draw: () => void) => {
    const change = frame.changing?.[id];
    if (change && change.progress < 1) {
      before = { id, ...change };
      draw();
      before = null;
      g.globalAlpha = Math.max(0, change.progress);
    }
    draw();
    g.globalAlpha = 1;
  };
  const base = (state: LayerState) => (model.illustration && state === "waiting" ? { ...INK.set, stroke: "#8d9499" } : INK[state]);
  const ink = (id: LayerId, state: LayerState = stateOf(id)): Style =>
    selected === id && state !== "failed" ? { ...base(state), stroke: "#ffffff", width: 1.6 } : base(state);
  const detailed = (state: LayerState) => model.illustration || (state !== "waiting" && state !== "removed");
  const balloons: Array<{ layer: LayerId; number: number; spot: Point }> = [];
  const part = (layer: LayerId, number: number, spot: Point) => {
    if (!before) balloons.push({ layer, number, spot });
  };
  /** Slotted screw heads at a plate's corners. */
  const screws = (y: number, style: Style) =>
    CORNERS.forEach(({ x, z }) => {
      disc(x, y, z, 0.075, fine(style), "#33383c");
      line(
        [
          [x - 0.045, y, z],
          [x + 0.045, y, z],
        ],
        fine(style),
      );
    });
  /** Bolts hanging between two plates, on the axes they are assembled along. */
  const bolts = (from: number, to: number, corners: typeof CORNERS) => {
    if (apart < 0.3 || !model.illustration) return;
    const gone = model.layers.every((layer) => layer.state === "removed");
    const style = { stroke: gone ? "#565b60" : "#7d8489", width: 0.9, dash: [] };
    const y = (from + to) / 2;
    corners.forEach(({ x, z }) => {
      cylinder(x, y - 0.12, z, 0.032, 0.17, style);
      cylinder(x, y + 0.05, z, 0.07, 0.05, style, 8);
    });
  };
  const near = CORNERS.filter(({ x, z }) => x * Math.sin(yaw) + z * Math.cos(yaw) > -0.4);
  /** The assembly axes, seen between two plates while the box is open. */
  const axes = (from: number, to: number) => {
    if (apart > 0.12)
      near.forEach(({ x, z }) =>
        line(
          [
            [x, from, z],
            [x, to, z],
          ],
          { stroke: "#565b60", width: 0.9, dash: [7, 3, 1, 3] },
        ),
      );
    bolts(from, to, near);
  };

  g.clearRect(0, 0, width, height);
  g.lineJoin = "round";
  g.lineCap = "round";

  // Fixed system image: read-only layers pressed together, with the Python chip on its face.
  const floor = level(0);
  const tray = level(1);
  const bench = level(2) + 0.12;
  const lid = level(4) + 0.45;
  show("image", () => {
    const image = ink("image");
    const imageParts = detailed(stateOf("image"));
    if (imageParts) {
      for (const { x, z } of farFirst(CORNERS)) cylinder(x, floor - 0.1, z, 0.14, 0.1, fine(image));
      [0, 0.1, 0.2].forEach((y, index) => box([0, floor + y, 0], [2 - index * 0.03, 0.075, 2 - index * 0.03], image, { lift: index * 2 }));
      const top = floor + 0.275;
      for (let index = -3; index <= 3; index += 1) {
        const etched = { stroke: "#3d4246", width: 0.8, dash: [] };
        line(
          [
            [index * 0.5, top, -1.9],
            [index * 0.5, top, 1.9],
          ],
          etched,
        );
        line(
          [
            [-1.9, top, index * 0.5],
            [1.9, top, index * 0.5],
          ],
          etched,
        );
      }
      // Traces run from the chip to the plate's edge.
      for (const offset of [-0.36, -0.18, 0, 0.18, 0.36]) {
        for (const side of [-1, 1]) {
          const out = side * 1.55;
          line(
            [
              [side * 0.6, top, offset],
              [side * 0.95, top, offset],
              [side * 1.15, top, offset * 2.4],
              [out, top, offset * 2.4],
            ],
            fine(image),
          );
          disc(out, top, offset * 2.4, 0.045, fine(image), PAPER);
          line(
            [
              [offset, top, side * 0.6],
              [offset, top, side * 0.95],
              [offset * 2.4, top, side * 1.15],
              [offset * 2.4, top, out],
            ],
            fine(image),
          );
          disc(offset * 2.4, top, out, 0.045, fine(image), PAPER);
        }
      }
      screws(top, image);
      box([0, top, 0], [0.62, 0.07, 0.62], image, { lift: 4 });
      box([0, top + 0.07, 0], [0.4, 0.05, 0.4], image, { lift: 14 });
      disc(-0.27, top + 0.12, -0.27, 0.05, fine(image), PAPER);
      // The digest, stamped on the sides that face the reader.
      SIDES.forEach((_, side) => {
        if (!facing(side)) return;
        const p = onSide(side, [0, floor + 0.2, 0], [1.94, 0.075, 1.94]);
        [0, 1, 3, 4, 6, 9, 10, 12, 13, 15, 18, 19, 21, 24].forEach((bar) =>
          path([p(0.07 + bar * 0.011, 0.2), p(0.07 + bar * 0.011, 0.85)], fine(image), null, false),
        );
      });
      part("image", 1, at(1.2, floor + 0.14, 2));
      part("image", 2, at(0, top + 0.12, 0));
      part("image", 3, at(-1.55, floor + 0.24, 1.94));
    } else box([0, floor, 0], [2, 0.275, 2], image);
  });

  // Verified inputs: one strapped crate per package (up to eleven drawn) and the dataset as a stack of platters.
  axes(floor + 0.28, level(1));
  show("inputs", () => {
    const inputs = ink("inputs");
    const inputParts = detailed(stateOf("inputs"));
    box([0, tray, 0], [2, 0.05, 2], inputs);
    if (inputParts) {
      screws(tray + 0.05, inputs);
      path(
        [at(-1.62, tray + 0.05, -1.62), at(1.62, tray + 0.05, -1.62), at(1.62, tray + 0.05, 1.62), at(-1.62, tray + 0.05, 1.62)],
        fine(inputs),
      );
    }
    const known = model.packages > 0 || model.dataset;
    const planned = !known && (stateOf("inputs") === "waiting" || stateOf("inputs") === "active");
    const packages = planned ? 7 : Math.min(model.packages, 11);
    const crates = packages + (model.dataset || planned ? 1 : 0);
    const columns = crates > 8 ? 4 : Math.max(2, Math.ceil(crates / 2));
    const rows = Math.max(1, Math.ceil(crates / columns));
    const isDataset = (index: number) => index >= packages;
    farFirst(
      Array.from({ length: crates }, (_, index) => ({
        x: ((index % columns) - (columns - 1) / 2) * (3.3 / columns),
        z: (Math.floor(index / columns) - (rows - 1) / 2) * (3.1 / rows),
        index,
      })),
    ).forEach(({ x, z, index }) => {
      const y = tray + 0.05;
      if (isDataset(index)) {
        const style = inputs;
        const radius = Math.min(1.35 / columns, 0.42);
        if (!inputParts) return box([x, y, z], [radius, 0.6, radius], style);
        for (const lift of [0, 1, 2]) cylinder(x, y + lift * 0.2, z, radius, 0.16, style, lift * 5);
        disc(x, y + 0.56, z, radius * 0.35, fine(style), PAPER);
        part("inputs", 2, at(x, y + 0.56, z));
        return;
      }
      const size: Vec = [1.2 / columns, 0.26 + (index % 3) * 0.05, Math.min(1 / rows, 0.5)];
      box([x, y, z], size, inputs);
      if (!inputParts) return;
      const lid = y + size[1];
      const thin = fine(inputs);
      line(
        [
          [x, lid, z - size[2]],
          [x, lid, z + size[2]],
        ],
        thin,
      );
      SIDES.forEach(([nx], side) => {
        if (!facing(side)) return;
        const p = onSide(side, [x, y, z], size);
        if (!nx) path([p(0.5, 0), p(0.5, 1)], thin, null, false);
        path([p(0, 0.74), p(1, 0.74)], thin, null, false);
        // The checked hash: a small label with a tick.
        path([p(0.62, 0.18), p(0.92, 0.18), p(0.92, 0.58), p(0.62, 0.58)], thin, "#33383c");
        path([p(0.69, 0.38), p(0.75, 0.27), p(0.86, 0.5)], { ...thin, stroke: inputs.stroke, width: 1 }, null, false);
      });
      if (index === 0) part("inputs", 1, at(x, lid, z));
    });
    if (inputParts) part("inputs", 3, at(1.62, tray + 0.05, 1.62));
  });

  // The runs: one machine per engineer. While it runs, its lit bars are its share of the CPU limit.
  axes(tray + 0.06, level(2) + 0.12);
  show("runs", () => {
    const runs = ink("runs");
    box([0, bench, 0], [2, 0.05, 2], runs);
    if (detailed(stateOf("runs"))) screws(bench + 0.05, runs);
    const machines = model.runs.length
      ? model.runs
      : [
          { key: "a", state: "waiting" as const, load: 0 },
          { key: "b", state: "waiting" as const, load: 0 },
        ];
    const placed = machines.map((machine, index) => ({
      ...machine,
      index,
      x: (index - (machines.length - 1) / 2) * (3.5 / machines.length),
      z: 0,
    }));
    farFirst(placed).forEach((machine) => {
      const active = machine.state === "active";
      const gone = stateOf("runs") === "removed";
      const style = gone ? runs : ink("runs", machine.state);
      const from: Vec = [machine.x, bench + 0.05, 0];
      const size: Vec = [Math.min(1.3 / machines.length, 0.75), 0.56, 1.35];
      if (!detailed(gone ? "removed" : machine.state)) return box(from, size, style);
      const thin = fine(style);
      box(from, size, style, { lift: active ? 4 + pulse * 12 : 0 });
      const top = from[1] + size[1];
      // Cooling fans and a seam on the lid.
      for (const z of [-0.8, 0, 0.8]) {
        const r = Math.min(size[0] * 0.62, 0.3);
        disc(machine.x, top, z, r, thin, PAPER);
        disc(machine.x, top, z, r * 0.62, thin, null);
        disc(machine.x, top, z, r * 0.22, thin, "#44494d");
      }
      SIDES.forEach(([nx], side) => {
        if (!facing(side)) return;
        const p = onSide(side, from, size);
        const rect = (u: number, v: number, w: number, h: number, fill: string | null, pencil: Style | null = thin) =>
          path([p(u, v), p(u + w, v), p(u + w, v + h), p(u, v + h)], pencil, fill);
        if (nx) {
          // Drive bays along the length, then a panel with the command's output.
          for (let bay = 0; bay < 5; bay += 1) {
            rect(0.05 + bay * 0.095, 0.14, 0.075, 0.72, PAPER);
            path([p(0.07 + bay * 0.095, 0.3), p(0.105 + bay * 0.095, 0.3)], thin, null, false);
          }
          rect(0.57, 0.14, 0.38, 0.72, "#101213", { ...thin, stroke: style.stroke });
          [0.7, 0.56, 0.42, 0.28].forEach((v, row) =>
            path(
              [p(0.6, v), p(0.6 + [0.24, 0.3, 0.17, 0.27][row]!, v)],
              { ...thin, stroke: active ? "#f1f2f2" : thin.stroke },
              null,
              false,
            ),
          );
        } else {
          // The end panel: a CPU meter over a vent.
          const lit = active ? Math.round(Math.max(machine.load, 0.02) * 8) : machine.state === "set" ? 0 : -1;
          for (let bar = 0; bar < 8; bar += 1) rect(0.12 + bar * 0.097, 0.52, 0.066, 0.3, bar < lit ? "#f1f2f2" : PAPER);
          for (const v of [0.14, 0.24, 0.34]) path([p(0.12, v), p(0.88, v)], thin, null, false);
        }
      });
      if (machine.index === 0) {
        part("runs", 1, at(machine.x, top, -0.8));
        const long = facing(1) ? 1 : 3;
        part("runs", 2, onSide(long, from, size)(0.76, 0.5));
        part("runs", 3, onSide(facing(2) ? 2 : 0, from, size)(0.5, 0.67));
      }
    });
  });

  // Read-only system: glass walls in a braced frame, with the limits on its face and a lock.
  axes(bench + 0.06, level(3) + 0.2);
  show("system", () => {
    const system = ink("system");
    const shell: Vec = [0, level(3) + 0.2, 0];
    const walls: Vec = [2, 0.5, 2];
    box(shell, walls, system, { fill: "rgb(26 28 30 / 55%)" });
    box([0, level(3) + 0.7, 0], [1.55, 0.02, 1.55], system, { fill: "rgb(26 28 30 / 40%)" });
    if (detailed(stateOf("system"))) {
      const thin = fine(system);
      screws(level(3) + 0.7, system);
      SIDES.forEach((_, side) => {
        if (!facing(side)) return;
        const p = onSide(side, shell, walls);
        path([p(0.02, 0.1), p(0.98, 0.1), p(0.98, 0.9), p(0.02, 0.9)], thin);
        for (const u of [0.06, 0.94])
          for (const v of [0.22, 0.78]) path([p(u - 0.006, v), p(u + 0.006, v)], { ...thin, width: 2.4 }, null, false);
        // Light across the glass.
        path([p(0.72, 0.9), p(0.66, 0.1)], { ...thin, stroke: "#3d4246" }, null, false);
        path([p(0.77, 0.9), p(0.71, 0.1)], { ...thin, stroke: "#3d4246" }, null, false);
        // Four limits: CPU, memory, processes and time.
        if (facing(2) ? side === 2 : side === 0) {
          [0.14, 0.25, 0.36, 0.47].forEach((u, dial) => {
            const [x, y] = p(u + 0.04, 0.46);
            g.beginPath();
            g.arc(x, y, scale * 0.13, 0, Math.PI * 2);
            g.fillStyle = PAPER;
            g.fill();
            g.strokeStyle = system.stroke;
            g.lineWidth = 1;
            g.stroke();
            const turn = [-2.4, -0.7, -1.9, -1.1][dial]!;
            path(
              [
                [x, y],
                [x + Math.cos(turn) * scale * 0.09, y + Math.sin(turn) * scale * 0.09],
              ],
              { ...system, width: 1.2 },
              null,
              false,
            );
          });
          part("system", 2, p(0.29, 0.46));
        } else {
          const [x, y] = p(0.5, 0.36);
          const s = scale * 0.11;
          g.beginPath();
          g.arc(x, y - s * 0.9, s * 0.65, Math.PI, 0);
          g.strokeStyle = system.stroke;
          g.lineWidth = 1.6;
          g.stroke();
          path(
            [
              [x - s, y - s * 0.9],
              [x + s, y - s * 0.9],
              [x + s, y + s * 0.7],
              [x - s, y + s * 0.7],
            ],
            system,
            "#33383c",
          );
          part("system", 3, [x, y]);
        }
      });
      part("system", 1, at(0, level(3) + 0.72, 0));
    }
  });

  // No network: a bolted lid with its socket crossed out, and the cable left unplugged beside it.
  axes(level(3) + 0.72, lid);
  show("network", () => {
    const network = ink("network");
    const lidParts = detailed(stateOf("network"));
    if (lidParts) {
      box([0, lid, 0], [2, 0.08, 2], network);
      box([0, lid + 0.08, 0], [1.86, 0.06, 1.86], network, { lift: 3 });
    } else box([0, lid, 0], [2, 0.14, 2], network);
    const face = lid + 0.14;
    if (lidParts) {
      const thin = fine(network);
      const rim = [-1.35, 1.35];
      path([at(rim[0]!, face, rim[0]!), at(rim[1]!, face, rim[0]!), at(rim[1]!, face, rim[1]!), at(rim[0]!, face, rim[1]!)], thin);
      CORNERS.forEach(({ x, z }) => cylinder(x * 0.89, face, z * 0.89, 0.085, 0.06, network, 6));
      [0, 1].forEach((side) =>
        [-0.6, -0.2, 0.2, 0.6].forEach((offset) => disc(side ? 1.6 : offset * 1.6, face, side ? offset * 1.6 : 1.6, 0.05, thin, PAPER)),
      );
      // The empty socket.
      box([0, face, 0], [0.55, 0.05, 0.55], network, { lift: 6 });
      path(
        [at(-0.36, face + 0.05, -0.3), at(0.36, face + 0.05, -0.3), at(0.36, face + 0.05, 0.3), at(-0.36, face + 0.05, 0.3)],
        thin,
        "#101213",
      );
      part("network", 1, at(1.35, face, -1.35));
      part("network", 3, at(-1.6, face + 0.06, 1.6));
    }
    const crossAt = lidParts ? face + 0.05 : face;
    const cross = { ...network, width: network.width + 1 };
    line(
      [
        [-0.5, crossAt, -0.5],
        [0.5, crossAt, 0.5],
      ],
      cross,
    );
    line(
      [
        [0.5, crossAt, -0.5],
        [-0.5, crossAt, 0.5],
      ],
      cross,
    );
    if (lidParts && apart > 0.3) {
      // A cable that ends in the air: its plug faces the socket and never reaches it.
      const [sx, sy] = [-1, 1].map((x) => at(x * 2.05, face, 0)).sort((a, b) => a[0] - b[0])[0]!;
      const u = scale;
      for (const pencil of [
        { stroke: network.stroke, width: 5, dash: [] },
        { stroke: PAPER, width: 3, dash: [] },
      ]) {
        g.beginPath();
        g.moveTo(sx - 0.38 * u, sy + 1.05 * u);
        g.bezierCurveTo(sx - 0.62 * u, sy + 0.4 * u, sx - 0.5 * u, sy - 0.42 * u, sx - 0.12 * u, sy - 0.34 * u);
        g.strokeStyle = pencil.stroke;
        g.lineWidth = pencil.width;
        g.stroke();
      }
      const plug = (x: number, y: number): Point => [sx + (x * 0.97 - y * 0.24) * u, sy + (-0.34 + x * 0.24 + y * 0.97) * u];
      path([plug(-0.14, -0.09), plug(0.1, -0.09), plug(0.1, 0.09), plug(-0.14, 0.09)], network, "#33383c");
      for (const y of [-0.045, 0.045]) path([plug(0.1, y), plug(0.2, y)], { ...network, width: 1.8 }, null, false);
      part("network", 2, plug(-0.02, 0));
    }
  });

  // The paper lies above the lid. Its number is a solid bar until the study reveals it.
  const sheet = (x: number, z: number, y = 0): Point => at(x, paperAt + y, z);
  if (!frame.labOnly)
    show("paper", () => {
      const paper = ink("paper");
      const revealed = before ? before.revealed : model.revealed;
      const page = (y: number, shift: number) =>
        path(
          [
            sheet(-0.95 + shift, -1.25 + shift, y),
            sheet(0.95 + shift, -1.25 + shift, y),
            sheet(0.95 + shift, 1.25 + shift, y),
            sheet(-0.95 + shift, 1.25 + shift, y),
          ],
          paper,
          "#202326",
        );
      if (detailed(stateOf("paper"))) [-0.14, -0.07].forEach((y, index) => page(y, (index - 2) * -0.03));
      page(0, 0);
      drawPrint(path, sheet, paper, stateOf("paper") === "active" ? "#a9afb3" : "#70777c", !revealed);
      part("paper", 1, sheet(0.25, 0.92));
      part("paper", 2, sheet(-0.42, -0.42));
    });

  // Numbered parts of the layer the reader picked, matching the list under the drawing.
  for (const { layer, number, spot } of balloons) {
    if (layer !== selected || stateOf(layer) === "failed") continue;
    g.beginPath();
    g.arc(spot[0], spot[1], 11, 0, Math.PI * 2);
    g.fillStyle = "#f1f2f2";
    g.fill();
    g.strokeStyle = PAPER;
    g.lineWidth = 2;
    g.stroke();
    g.fillStyle = PAPER;
    g.font = '600 13px "Hanken Grotesk Variable", sans-serif';
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(String(number), spot[0], spot[1] + 0.5);
  }

  const right = Math.max(...[2, -2].flatMap((x) => [2, -2].map((z) => at(x, 0, z)[0])));
  const anchor = (y: number, x = right) => ({ x, y: at(0, y, 0)[1] });
  return {
    paper: anchor(paperAt, Math.max(...[0.95, -0.95].flatMap((x) => [1.25, -1.25].map((z) => sheet(x, z)[0])))),
    network: anchor(lid + 0.07),
    system: anchor(level(3) + 0.45),
    runs: anchor(bench + 0.1),
    inputs: anchor(tray + 0.1),
    image: anchor(floor + 0.14),
  };
}

/** Spreads labels so none overlap, moving each as little as possible from its layer. */
export function spreadLabels(wanted: readonly number[], heights: readonly number[], top: number, bottom: number): number[] {
  const centres = [...wanted];
  const space = (index: number) => (heights[index - 1]! + heights[index]!) / 2;
  let floor = top;
  centres.forEach((value, index) => {
    const least = index === 0 ? top + heights[0]! / 2 : floor + space(index);
    centres[index] = Math.max(value, least);
    floor = centres[index]!;
  });
  let ceiling = bottom;
  for (let index = centres.length - 1; index >= 0; index -= 1) {
    const most = index === centres.length - 1 ? bottom - heights[index]! / 2 : ceiling - space(index + 1);
    centres[index] = Math.min(centres[index]!, most);
    ceiling = centres[index]!;
  }
  return centres;
}
