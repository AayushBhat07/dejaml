import { drawPrint, fine, PAPER, type Point, type Style, type Vec } from "./draw";
import { BRIGHT, clear, DARK, ease, LINE, SHEET, tools, type DrawScene, type Moment } from "./scenes";

/** Where the gate stands along the belt, and where each of the four objects does. */
const GATE = -2.95;
/** Turned less than the lab, so the row of objects runs across the panel. */
const YAW = 0.5;
const COS = Math.cos(YAW);
const SIN = Math.sin(YAW);
const PASS = "#a5d6b7";
const STOP = "#e8c68c";
const DIM: Style = { stroke: "#8d9499", width: 1.1, dash: [] };

type Tools = ReturnType<typeof tools>;
/** What an object is drawn with: its outline, its details, and the height it stands on. */
type Kit = { g: CanvasRenderingContext2D; t: Tools; edge: Style; thin: Style; y: number; z: number };
type Item = { x: number; draw: (kit: Kit) => void };

/** Letters lying on a surface: `origin` is where they start, `across` and `down` the way a unit of each goes on screen. */
function letters(g: CanvasRenderingContext2D, text: string, origin: Point, across: Point, down: Point, size: number, fill: string) {
  g.save();
  g.transform(across[0] / 100, across[1] / 100, down[0] / 100, down[1] / 100, origin[0], origin[1]);
  g.font = `600 ${size * 100}px ui-monospace, Menlo, monospace`;
  g.textBaseline = "middle";
  g.fillStyle = fill;
  g.fillText(text, 0, 0);
  g.restore();
}

/** A slab turned by `turn` on its own spot: half-width, height, half-depth. Returns its top, as a surface to draw on. */
function slab({ at, path }: Tools, x: number, y: number, z: number, [a, h, d]: Vec, turn: number, edge: Style, top: string) {
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const on = (u: number, v: number, lift = h) => at(x + u * cos - v * sin, y + lift, z + u * sin + v * cos);
  const corners = [
    [-a, -d],
    [a, -d],
    [a, d],
    [-a, d],
  ] as const;
  corners.forEach(([u, v], index) => {
    const [u2, v2] = corners[(index + 1) % 4]!;
    // A side faces the reader when its lower edge runs from right to left on screen.
    if (on(u, v)[0] <= on(u2, v2)[0]) return;
    path([on(u, v, 0), on(u2, v2, 0), on(u2, v2), on(u, v)], edge, index === 1 ? "#191b1d" : "#202326");
  });
  path(
    corners.map(([u, v]) => on(u, v)),
    edge,
    top,
  );
  return on;
}

/** A window of code, standing up. `rows` are how far in and how long each line is. */
function codeWindow({ g, t, edge, thin, y, z }: Kit, x: number, name: string, rows: Array<[number, number]>, sign: string) {
  const size: Vec = [0.7, 1, 0.07];
  t.box([x, y, z], [0.5, 0.05, 0.3], edge);
  const from: Vec = [x, y + 0.05, z];
  t.box(from, size, edge, { lift: 4 });
  const p = t.face(2, from, size);
  t.rect(p, 0.04, 0.05, 0.92, 0.76, thin, DARK);
  t.stroke(p, [0.04, 0.84], [0.96, 0.84], thin);
  for (const u of [0.08, 0.14, 0.2]) t.stroke(p, [u, 0.915], [u + 0.002, 0.915], { ...thin, width: 3 });
  const o = p(0, 0);
  const across: Point = [p(1, 0)[0] - o[0], p(1, 0)[1] - o[1]];
  const down: Point = [0, o[1] - p(0, 1)[1]];
  const unit = 1 / (2 * size[0]);
  const wide: Point = [across[0] * unit, across[1] * unit];
  letters(g, name, p(name.length > 3 ? 0.56 : 0.74, 0.915), wide, down, 0.14, edge.stroke);
  rows.forEach(([indent, long], row) => {
    const v = 0.73 - row * 0.115;
    t.stroke(p, [0.09, v], [0.115, v], thin);
    t.stroke(p, [0.18 + indent, v], [0.18 + indent + long, v], { ...edge, stroke: row % 3 ? "#8d9499" : edge.stroke, width: 1.4 });
  });
  letters(g, sign, p(sign.length > 3 ? 0.44 : 0.58, 0.2), wide, down, 0.24, edge.stroke);
}

/** The belt, the gate over it and the objects on it. Returns where each object is, for the pointer. */
function scene(g: CanvasRenderingContext2D, width: number, height: number, { played, lit }: Moment, good: boolean, items: Item[]) {
  clear(g, width, height);
  const [start, end] = [good ? -4.45 : -3.75, 3.7];
  const deep = 1.12;
  const tall = 1.2;
  // Fitted to its outline: the belt's ends left and right, the gate's sign above, the near corner below.
  const [left, right] = [start * COS - deep * SIN, end * COS + deep * SIN];
  const [top, bottom] = [(GATE * SIN - 0.36 * COS) * 0.42 - tall - 0.78, (end * SIN + deep * COS) * 0.42 + 0.3];
  const scale = Math.min((width - 6) / (right - left), (height - 6) / (bottom - top));
  const cx = width / 2 - ((left + right) / 2) * scale;
  const cy = height / 2 - ((top + bottom) / 2) * scale;
  const t = tools(g, scale, cx, cy, YAW);
  const { at, path, line, box, disc, face, rect, stroke, flat } = t;
  const edge = good ? LINE : DIM;
  const thin = fine(edge);

  // The belt: a long bed on feet, rollers under the way in and a marked place for each object.
  for (const x of [start + 0.3, (start + end) / 2, end - 0.3]) for (const z of [-0.9, 0.9]) t.cylinder(x, -0.28, z, 0.09, 0.12, thin);
  const bed: Vec = [(start + end) / 2, -0.16, 0];
  const size: Vec = [(end - start) / 2, 0.16, deep];
  box(bed, size, edge);
  const front = face(2, bed, size);
  rect(front, 0.012, 0.2, 0.976, 0.6, thin);
  for (let mark = 1; mark < 12; mark += 1) stroke(front, [mark / 12, 0.36], [mark / 12, 0.64], thin);
  for (const z of [-0.98, 0.98])
    line(
      [
        [start + 0.08, 0, z],
        [end - 0.08, 0, z],
      ],
      thin,
    );
  for (let x = start + 0.18; x < GATE + (good ? 1.7 : 0.5); x += 0.2)
    line(
      [
        [x, 0, -0.88],
        [x, 0, 0.88],
      ],
      { stroke: "#3d4246", width: 1, dash: [] },
    );
  const places = good ? items.slice(1) : items;
  for (const { x } of places) {
    flat(x, 0, 0, 0.74, 0.88, thin, "#1d1f21");
    for (const [a, d] of [
      [-0.66, -0.8],
      [0.66, -0.8],
      [0.66, 0.8],
      [-0.66, 0.8],
    ] as const)
      disc(x + a, 0, d, 0.03, thin, "#33383c");
  }

  const any = Math.max(...lit);
  const shut = good ? 0 : ease(played, 0.35, 0.72);
  const done = ease(played, 0.68, 0.8);
  const accent = good ? PASS : STOP;
  const post = (z: number) => {
    box([GATE, 0, z], [0.17, 0.08, 0.17], edge);
    box([GATE, 0.08, z], [0.12, tall - 0.08, 0.1], edge);
    const p = face(1, [GATE, 0.08, z], [0.12, tall - 0.08, 0.1]);
    for (const v of [0.2, 0.4, 0.6, 0.8]) stroke(p, [0.3, v], [0.7, v], thin);
  };
  const gateTop = () => {
    const beam: Vec = [GATE, tall, 0];
    const wide: Vec = [0.2, 0.24, 1.1];
    box(beam, wide, edge, { lift: 3 });
    const p = face(1, beam, wide);
    rect(p, 0.04, 0.2, 0.92, 0.6, thin, DARK);
    for (let eye = 0; eye < 9; eye += 1) rect(p, 0.1 + eye * 0.092, 0.38, 0.05, 0.24, null, done > eye / 9 ? edge.stroke : "#33383c");
    // The lamp says it twice: by its colour, and by a tick or a bar.
    const sign: Vec = [GATE, tall + 0.24, 0];
    const plate: Vec = [0.09, 0.5, 0.36];
    box(sign, plate, edge, { lift: 3 });
    const q = face(1, sign, plate);
    const ring = (r: number, style: Style | null, fill: string | null) =>
      path(
        Array.from({ length: 28 }, (_, step) => {
          const turn = (step * Math.PI) / 14;
          return q(0.5 + (Math.cos(turn) * r) / 0.72, 0.5 + (Math.sin(turn) * r) / 0.5);
        }),
        style,
        fill,
      );
    ring(0.2, edge, DARK);
    ring(0.15, null, "#33383c");
    g.globalAlpha = done;
    ring(0.15, null, accent);
    const glyph = good ? [q(0.38, 0.5), q(0.47, 0.38), q(0.63, 0.64)] : [q(0.37, 0.5), q(0.63, 0.5)];
    path(glyph, { stroke: PAPER, width: Math.max(1.6, scale * 0.045), dash: [] }, null, false);
    g.globalAlpha = 1;
  };

  const place = (index: number, shift: number, alpha: number) => {
    const glow = lit[index]!;
    const bright = glow > 0.5 || (good && any < 0.5);
    const draw = (to: CanvasRenderingContext2D, pencil: Tools) =>
      items[index]!.draw({
        g: to,
        t: pencil,
        edge: bright ? BRIGHT : edge,
        thin: fine(glow > 0.5 ? BRIGHT : edge),
        y: 0.02 + shift + glow * 0.14,
        z: glow * 0.12,
      });
    // The others step back while one is picked. A see-through object is drawn on a sheet of its own
    // first, so its parts don't show through each other.
    const faded = alpha * (1 - 0.66 * any * (1 - glow));
    const sheet = faded < 0.995 ? spareSheet(g) : null;
    if (!sheet) return draw(g, t);
    draw(sheet, tools(sheet, scale, cx, cy, YAW));
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = faded;
    g.drawImage(sheet.canvas, 0, 0);
    g.restore();
  };

  post(-0.98);
  if (good) {
    // The paper comes out of the gate as it is read; the light on it is where the gate still looks.
    place(0, 0, 1);
  } else {
    // The shutter comes down on its rails.
    const foot = tall * (1 - shut);
    const wall = (z: number, y: number) => at(GATE, y, z);
    path([wall(-0.88, foot), wall(0.88, foot), wall(0.88, tall), wall(-0.88, tall)], edge, "#202326");
    for (let y = tall - 0.13; y > foot + 0.2; y -= 0.13) path([wall(-0.88, y), wall(0.88, y)], thin, null, false);
    if (shut > 0.05) {
      const band = Math.min(0.16, tall - foot);
      path([wall(-0.88, foot), wall(0.88, foot), wall(0.88, foot + band), wall(-0.88, foot + band)], edge, DARK);
      for (let z = -0.8; z < 0.75; z += 0.2)
        path([wall(z, foot), wall(z + 0.1, foot), wall(z + 0.18, foot + band), wall(z + 0.08, foot + band)], null, STOP);
    }
  }
  post(0.98);
  gateTop();

  items.forEach((_, index) => {
    if (good && index === 0) return;
    const from = good ? 0.38 + index * 0.1 : index * 0.07;
    const landed = ease(played, from, from + 0.24);
    if (landed > 0) place(index, (1 - landed) * 0.35, landed);
  });
  return items.map(({ x }) => {
    const [px, py] = at(x, 0.32, 0);
    return { x: px, y: py, r: scale * 0.74 };
  });
}

let spare: CanvasRenderingContext2D | null = null;
/** An empty sheet the size of the drawing, shared by all of them. */
function spareSheet(g: CanvasRenderingContext2D) {
  spare ??= document.createElement("canvas").getContext("2d");
  if (!spare) return null;
  const { width, height } = g.canvas;
  if (spare.canvas.width !== width || spare.canvas.height !== height) Object.assign(spare.canvas, { width, height });
  spare.setTransform(1, 0, 0, 1, 0, 0);
  spare.clearRect(0, 0, width, height);
  spare.setTransform(g.getTransform());
  spare.lineJoin = "round";
  spare.lineCap = "round";
  return spare;
}

/** A paper that works: it passes the gate, and its code, a processor and its data are waiting behind. */
export const drawFits: DrawScene = (g, width, height, moment) => {
  const x = -3.55 + ease(moment.played, 0.05, 0.6) * 1.4;
  const paper: Item = {
    x,
    draw: ({ t, edge, y, z }) => {
      for (const sheet of [0, 1, 2]) {
        const slip = (2 - sheet) * 0.035;
        // Its head points away from the gate's reader, so the text runs along the belt.
        const on = (across: number, along: number) => t.at(x + slip + along * 0.68, y + sheet * 0.04, z + slip - across * 0.7);
        t.path([on(-0.95, -1.25), on(0.95, -1.25), on(0.95, 1.25), on(-0.95, 1.25)], sheet === 2 ? edge : LINE, SHEET);
        if (sheet < 2) continue;
        // Text you can select: a few lines of it are.
        for (let row = 0; row < 3; row += 1) {
          const from = -0.68 + row * 0.11;
          t.path([on(-0.78, from), on(-0.05, from), on(-0.05, from + 0.09), on(-0.78, from + 0.09)], null, "#5b6166");
        }
        drawPrint(t.path, on, edge, "#a9afb3", false);
      }
      // The gate's light, where it falls on the page.
      if (Math.abs(GATE - x) < 0.84)
        t.line(
          [
            [GATE, y + 0.085, z - 0.68],
            [GATE, y + 0.085, z + 0.68],
          ],
          { stroke: PASS, width: 1.8, dash: [] },
        );
    },
  };
  return scene(g, width, height, moment, true, [
    paper,
    {
      x: -0.1,
      draw: (kit) => {
        const rows: Array<[number, number]> = [
          [0, 0.4],
          [0.08, 0.5],
          [0.08, 0.34],
          [0.16, 0.44],
          [0.16, 0.2],
          [0, 0.24],
        ];
        codeWindow(kit, -0.1, ".py", rows, ">>>");
      },
    },
    {
      x: 1.5,
      draw: ({ t, edge, thin, y, z }) => {
        const x = 1.5;
        // An ordinary processor: pins on every side, a lid and the die under it.
        for (let pin = 0; pin < 9; pin += 1) {
          const along = -0.48 + pin * 0.12;
          for (const side of [-1, 1]) {
            t.line(
              [
                [x + along, y, z + side * 0.62],
                [x + along, y, z + side * 0.76],
              ],
              { ...edge, width: 1.6 },
            );
            t.line(
              [
                [x + side * 0.62, y, z + along],
                [x + side * 0.76, y, z + along],
              ],
              { ...edge, width: 1.6 },
            );
          }
        }
        t.box([x, y, z], [0.62, 0.12, 0.62], edge);
        t.flat(x, y + 0.12, z, 0.54, 0.54, thin, null);
        t.box([x, y + 0.12, z], [0.4, 0.1, 0.4], edge, { lift: 10 });
        const top = y + 0.22;
        t.flat(x, top, z, 0.31, 0.31, thin, SHEET);
        for (const cut of [-0.1, 0.1]) {
          t.path([t.at(x + cut, top, z - 0.31), t.at(x + cut, top, z + 0.31)], thin, null, false);
          t.path([t.at(x - 0.31, top, z + cut), t.at(x + 0.31, top, z + cut)], thin, null, false);
        }
        t.disc(x - 0.47, y + 0.12, z + 0.47, 0.035, thin, "#a9afb3");
      },
    },
    {
      x: 2.9,
      draw: ({ t, edge, thin, y, z }) => {
        const x = 2.9;
        // A small dataset: three platters, as on the lab's tray.
        for (const lift of [0, 1, 2]) {
          t.cylinder(x, y + lift * 0.2, z, 0.56, 0.16, edge, lift * 5);
          const [px, py] = t.at(x, y + lift * 0.2 + 0.08, z);
          const r = t.at(x + 1, 0, z)[0] - t.at(x, 0, z)[0];
          for (const dot of [0, 1, 2]) {
            const u = px + r * (-0.36 + dot * 0.1);
            t.path(
              [
                [u, py + r * 0.24 + dot * 1.1],
                [u + 0.1, py + r * 0.24 + dot * 1.1],
              ],
              { ...thin, width: 2 },
              null,
              false,
            );
          }
        }
        t.disc(x, y + 0.56, z, 0.4, thin, null);
        t.disc(x, y + 0.56, z, 0.18, thin, PAPER);
      },
    },
  ]);
};

/** What can't be taken yet: a shut gate, and four things held in front of it. */
export const drawStopped: DrawScene = (g, width, height, moment) =>
  scene(g, width, height, moment, false, [
    {
      x: -1.75,
      draw: ({ t, edge, thin, y, z }) => {
        // A photograph of a page: crooked, grey, and with smears where the text should be.
        const on = slab(t, -1.75, y, z, [0.62, 0.03, 0.8], 0.3, edge, "#33383c");
        t.path([on(-0.54, -0.7), on(0.5, -0.74), on(0.55, 0.68), on(-0.5, 0.72)], thin, "#4a4f53");
        const smear = (v: number, from: number, to: number, wide: number) =>
          t.path(
            Array.from({ length: 9 }, (_, step) => {
              const u = from + ((to - from) * step) / 8;
              return on(u, v + Math.sin(step * 2.3 + v * 9) * 0.007 + u * 0.05);
            }),
            { stroke: "#24272a", width: wide, dash: [] },
            null,
            false,
          );
        smear(-0.54, -0.32, 0.3, 3.4);
        [-0.34, -0.2, -0.06].forEach((v) => smear(v, -0.4, 0.4, 2.2));
        t.path([on(-0.4, 0.1), on(0.12, 0.08), on(0.14, 0.42), on(-0.38, 0.44)], null, "#33383c");
        [0.16, 0.3].forEach((v) => smear(v, 0.22, 0.42, 2.2));
        smear(0.56, -0.38, 0.2, 2.2);
        // The corners a camera looks for.
        for (const [u, v] of [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ] as const)
          t.path([on(u * 0.4, v * 0.76), on(u * 0.58, v * 0.76), on(u * 0.58, v * 0.58)], { ...edge, width: 1.6 }, null, false);
      },
    },
    {
      x: -0.1,
      draw: ({ t, edge, thin, y, z }) => {
        // A tall pile of disks behind a graphics card.
        const x = -0.1;
        for (let disk = 0; disk < 6; disk += 1) t.cylinder(x + 0.18, y + disk * 0.17, z - 0.52, 0.42, 0.13, edge, disk * 2);
        t.disc(x + 0.18, y + 0.98, z - 0.52, 0.15, thin, PAPER);
        const card: Vec = [x, y, z + 0.42];
        const size: Vec = [0.72, 0.24, 0.4];
        t.box(card, size, edge);
        const top = y + 0.24;
        t.flat(x, top, z + 0.42, 0.66, 0.34, thin, null);
        for (const fan of [-0.33, 0.33]) {
          t.disc(x + fan, top, z + 0.42, 0.29, edge, DARK);
          for (let blade = 0; blade < 7; blade += 1) {
            const turn = (blade * Math.PI * 2) / 7;
            t.line(
              [
                [x + fan + Math.cos(turn) * 0.08, top, z + 0.42 + Math.sin(turn) * 0.08],
                [x + fan + Math.cos(turn + 0.6) * 0.26, top, z + 0.42 + Math.sin(turn + 0.6) * 0.26],
              ],
              thin,
            );
          }
          t.disc(x + fan, top, z + 0.42, 0.08, thin, "#44494d");
        }
        const front = t.face(2, card, size);
        for (let fin = 0; fin < 16; fin += 1) t.stroke(front, [0.06 + fin * 0.058, 0.3], [0.06 + fin * 0.058, 0.82], thin);
        t.rect(front, 0.12, -0.02, 0.5, 0.18, edge, "#44494d");
        for (let pin = 1; pin < 10; pin += 1) t.stroke(front, [0.12 + pin * 0.05, 0], [0.12 + pin * 0.05, 0.14], thin);
        const end = t.face(1, card, size);
        for (const u of [0.12, 0.42]) t.rect(end, u, 0.3, 0.2, 0.36, thin, DARK);
      },
    },
    {
      x: 1.45,
      draw: (kit) => {
        const rows: Array<[number, number]> = [
          [0, 0.56],
          [0, 0.36],
          [0.05, 0.5],
          [0.05, 0.3],
          [0, 0.12],
        ];
        codeWindow(kit, 1.45, ".R .m", rows, "<-{}");
      },
    },
    {
      x: 3.02,
      draw: ({ t, edge, thin, y, z }) => {
        // Whole papers, one on another.
        const turns = [0.05, -0.06, 0.03, -0.03];
        turns.forEach((turn, index) => {
          const base = y + index * 0.17;
          const on = slab(t, 3.02, base, z, [0.56, 0.13, 0.74], turn, edge, SHEET);
          for (const lift of [0.045, 0.09]) {
            t.path([on(-0.56, 0.74, lift), on(0.56, 0.74, lift)], thin, null, false);
            t.path([on(0.56, 0.74, lift), on(0.56, -0.74, lift)], thin, null, false);
          }
          if (index === turns.length - 1) drawPrint(t.path, (u, v) => on(u * 0.56, v * 0.58), edge, thin.stroke, false);
        });
      },
    },
  ]);
