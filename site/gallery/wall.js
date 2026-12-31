// The gallery wall: every study in the list below hangs in a frame, and you walk along it. It reads the list itself, so
// both always say the same. Without WebGL or three.js the wall is removed and the page is the plain list.
import * as THREE from "three";

const $ = (id) => document.getElementById(id);
const wall = $("wall");
const stage = $("stage");
const text = (row, selector) => row.querySelector(selector)?.textContent ?? "";
const PAPERS = [...document.querySelectorAll(".study")].map((row) => {
  const badge = row.querySelector(".badge");
  const look = getComputedStyle(badge);
  return {
    title: text(row, "h2"),
    by: text(row, ".by"),
    claim: text(row, ".claim"),
    href: row.querySelector("h2 a").href,
    badge,
    ink: look.color,
    soft: look.backgroundColor,
    nums: row.querySelector(".nums"),
    cells: [...row.querySelectorAll(".nums > div")].map((cell) => ({
      name: text(cell, "dt"),
      value: text(cell, "dd"),
      over: cell.classList.contains("over"),
    })),
  };
});
const N = PAPERS.length;
const STEP = 4.8; // from one frame to the next; a sheet is 3 by 4
const NEAR = 5; // only sheets this close to you are drawn on, so a long wall stays light
const STILL = matchMedia("(prefers-reduced-motion: reduce)").matches;

function start() {
  const renderer = new THREE.WebGLRenderer({ canvas: stage, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xeceef4);
  scene.fog = new THREE.Fog(0xeceef4, 26, 58);
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 120);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xdfe3f0, 2.5));
  const sun = new THREE.DirectionalLight(0xfff8ee, 1.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -15, right: 15, top: 13, bottom: -13, near: 1, far: 50 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun, sun.target);

  // ── the room, in the colours of the site's own 3D model
  const std = (color, roughness = 0.86) => new THREE.MeshStandardMaterial({ color, roughness });
  const M = {
    wall: std(0xfcfdff),
    floor: std(0xdde1eb),
    side: std(0xcbd1de),
    dark: std(0x2a2f42, 0.6),
    wood: std(0xb08a63, 0.8),
    leaf: std(0x5aa77e),
    pot: std(0xd9c7b0),
    white: std(0xffffff),
  };
  const add = (geometry, material, x, y, z, parent = scene) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };
  const box = (w, h, d, material, x, y, z, parent) => add(new THREE.BoxGeometry(w, h, d), material, x, y, z, parent);
  const middle = ((N - 1) * STEP) / 2;
  const long = N * STEP + 50;
  box(long, 9, 0.3, M.wall, middle, 4.5, -0.25);
  box(long, 0.35, 0.12, M.side, middle, 0.17, -0.05);
  box(long, 0.2, 30, M.floor, middle, -0.1, 14.5);
  for (const x of [-STEP * 0.8, (N - 0.2) * STEP]) {
    add(new THREE.CylinderGeometry(0.5, 0.36, 0.8, 32), M.pot, x, 0.4, 1.1);
    for (let k = 0; k < 9; k++) {
      const turn = k * 2.4;
      const leaf = add(new THREE.SphereGeometry(0.5, 16, 12), M.leaf, x + Math.cos(turn) * 0.32, 1.35 + (k % 3) * 0.45, 1.1 + Math.sin(turn) * 0.32);
      leaf.rotation.set(Math.sin(turn) * 0.5, 0, -Math.cos(turn) * 0.5);
      leaf.scale.set(0.42, 1.25, 0.42);
    }
  }
  for (let i = 1; i < N; i += 3) {
    const x = (i + 0.5) * STEP;
    box(3.4, 0.22, 1, M.wood, x, 0.95, 4);
    for (const leg of [-1.3, 1.3]) box(0.2, 0.86, 0.8, M.dark, x + leg, 0.43, 4);
  }

  // ── one framed sheet for each study
  const lines = (g, words, width) => {
    const out = [""];
    for (const word of words.split(" ")) {
      const next = `${out.at(-1)} ${word}`.trim();
      if (out.at(-1) && g.measureText(next).width > width) out.push(word);
      else out[out.length - 1] = next;
    }
    return out;
  };
  function draw(paper) {
    const c = document.createElement("canvas");
    c.width = 960;
    c.height = 1280;
    const g = c.getContext("2d");
    g.fillStyle = "#fdfdfe";
    g.fillRect(0, 0, 960, 1280);
    g.font = '600 35px "JetBrains Mono", monospace';
    const label = paper.badge.textContent;
    g.fillStyle = paper.soft;
    g.beginPath();
    g.roundRect(70, 74, g.measureText(label).width + 68, 70, 35);
    g.fill();
    g.fillStyle = paper.ink;
    g.fillText(label, 104, 121);
    // the title gets smaller until it and the authors fit above the numbers
    let size = 82;
    let title;
    let by;
    do {
      size -= 8;
      g.font = '400 33px "Schibsted Grotesk", sans-serif';
      by = lines(g, paper.by, 820).slice(0, 3);
      g.font = `500 ${size}px "Newsreader", serif`;
      title = lines(g, paper.title, 820);
    } while (size > 34 && 240 + title.length * size * 1.08 + by.length * 44 > 900);
    let y = 240;
    g.fillStyle = "#151a2d";
    for (const line of title) {
      g.fillText(line, 70, y);
      y += size * 1.08;
    }
    g.fillStyle = "#586078";
    g.font = '400 33px "Schibsted Grotesk", sans-serif';
    for (const line of by) {
      g.fillText(line, 70, y + 4);
      y += 44;
    }
    g.fillStyle = "#d6dbe7";
    g.fillRect(70, 930, 820, 3);
    paper.cells.forEach((cell, i) => {
      const x = i % 2 ? 500 : 70;
      const top = 990 + Math.floor(i / 2) * 130;
      g.fillStyle = "#586078";
      g.font = '400 31px "Schibsted Grotesk", sans-serif';
      g.fillText(cell.name, x, top);
      g.fillStyle = cell.over ? "#b42318" : "#151a2d";
      g.font = '500 54px "JetBrains Mono", monospace';
      g.fillText(cell.value, x, top + 60, 380);
    });
    const map = new THREE.CanvasTexture(c);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    return new THREE.MeshStandardMaterial({ map, roughness: 0.9, emissive: 0xffffff, emissiveMap: map, emissiveIntensity: 0.22 });
  }
  const SHEET = new THREE.PlaneGeometry(3, 4);
  const lamp = new THREE.CylinderGeometry(0.1, 0.16, 0.5, 32);
  const sheets = PAPERS.map((paper, i) => {
    const frame = new THREE.Group();
    frame.position.set(i * STEP, 3.65, 0.06);
    scene.add(frame);
    const sheet = add(SHEET, M.white, 0, 0, 0.03, frame);
    sheet.userData.i = i;
    box(3.2, 4.2, 0.05, M.white, 0, 0, 0, frame);
    for (const [w, h, x, y] of [
      [3.5, 0.16, 0, 2.17],
      [3.5, 0.16, 0, -2.17],
      [0.16, 4.5, 1.67, 0],
      [0.16, 4.5, -1.67, 0],
    ])
      box(w, h, 0.18, M.dark, x, y, 0.02, frame);
    add(lamp, M.dark, i * STEP, 6.55, 0.45).rotation.x = 0.6;
    box(0.9, 0.14, 0.05, std(new THREE.Color(paper.ink), 0.6), i * STEP, 0.95, -0.07);
    return sheet;
  });
  function hang(at) {
    sheets.forEach((sheet, i) => {
      const close = Math.abs(i - at) <= NEAR;
      if (close && sheet.material === M.white) sheet.material = draw(PAPERS[i]);
      else if (!close && sheet.material !== M.white) {
        sheet.material.map.dispose();
        sheet.material.dispose();
        sheet.material = M.white;
      }
    });
  }

  // ── where you stand
  let goal = 0;
  let at = 0;
  let last = 0;
  let awake = false;
  let shown = -1;
  const to = new THREE.Vector3();
  const away = new THREE.Vector3();
  const index = () => Math.round(goal);
  function show() {
    if (shown === index()) return;
    shown = index();
    const paper = PAPERS[shown];
    const badge = $("wall-badge");
    badge.className = `badge ${paper.badge.dataset.verdict}`;
    badge.textContent = paper.badge.textContent;
    $("wall-title").textContent = paper.title;
    $("wall-claim").textContent = paper.claim;
    $("wall-nums").replaceChildren(...paper.nums.cloneNode(true).childNodes);
    $("wall-count").textContent = `${shown + 1} of ${N}`;
    $("wall-open").href = paper.href;
    // aria-disabled, not disabled: a button that is switched off while it has the focus would drop the keyboard
    $("wall-prev").setAttribute("aria-disabled", String(shown === 0));
    $("wall-next").setAttribute("aria-disabled", String(shown === N - 1));
    hang(shown);
  }
  function wake() {
    if (awake) return;
    awake = true;
    last = performance.now();
    requestAnimationFrame(frame);
  }
  function go(next) {
    goal = Math.min(N - 1, Math.max(0, next));
    if (STILL) at = goal;
    show();
    wake();
  }
  function frame(time) {
    const dt = Math.min(0.05, Math.max(0, time - last) / 1000);
    last = time;
    at += (goal - at) * (1 - Math.exp(-dt * 7));
    if (Math.abs(goal - at) < 0.0005) at = goal;
    sheets.forEach((sheet, i) => {
      sheet.parent.position.z = 0.06 + 0.45 * Math.max(0, 1 - Math.abs(i - at)); // the one you look at comes forward
    });
    to.set(at * STEP + 0.2, 3.3, 0);
    away.set(-4.4, 0.4, 15).multiplyScalar(stage.clientWidth <= 760 ? 1.12 : 1);
    camera.position.copy(to).add(away);
    camera.lookAt(to);
    sun.target.position.copy(to);
    sun.position.copy(to).add(away.set(7, 15, 11));
    renderer.render(scene, camera);
    if (at !== goal) requestAnimationFrame(frame);
    else awake = false;
  }
  new ResizeObserver(() => {
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // keeps the picture clear of the card: to its right on a wide screen, above it on a phone
    if (w <= 760) camera.setViewOffset(w, h, 0, h * 0.16, w, h);
    else camera.setViewOffset(w, h, -Math.min(190, w * 0.13), 0, w, h);
    wake();
  }).observe(stage);

  // ── moving along it: buttons, arrow keys, a drag, a sideways swipe or a click on a frame. Up and down still scrolls the page.
  $("wall-prev").addEventListener("click", () => go(index() - 1));
  $("wall-next").addEventListener("click", () => go(index() + 1));
  wall.addEventListener("keydown", (event) => {
    const by = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!by) return;
    event.preventDefault();
    go(index() + by);
  });
  let drag = null;
  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = { x: event.clientX, goal, moved: false };
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const by = drag.x - event.clientX;
    if (Math.abs(by) > 6) drag.moved = true;
    if (drag.moved) go(drag.goal + by / 190);
  });
  stage.addEventListener("pointerup", (event) => {
    if (!drag) return;
    let next = index();
    if (!drag.moved) {
      const area = stage.getBoundingClientRect();
      const ray = new THREE.Raycaster();
      const spot = new THREE.Vector2(((event.clientX - area.left) / area.width) * 2 - 1, 1 - ((event.clientY - area.top) / area.height) * 2);
      ray.setFromCamera(spot, camera);
      next = ray.intersectObjects(sheets, false)[0]?.object.userData.i ?? next;
    }
    drag = null;
    go(next);
  });
  stage.addEventListener("pointercancel", () => {
    drag = null;
    go(index());
  });
  let swipe = 0;
  stage.addEventListener(
    "wheel",
    (event) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      swipe += event.deltaX;
      if (Math.abs(swipe) < 60) return;
      go(index() + Math.sign(swipe));
      swipe = 0;
    },
    { passive: false },
  );
  show();
  wall.classList.add("ready");
}

try {
  const fonts = ['500 74px "Newsreader"', '400 33px "Schibsted Grotesk"', '600 35px "JetBrains Mono"', '500 54px "JetBrains Mono"'];
  await Promise.race([
    Promise.all(fonts.map((font) => document.fonts.load(font, "Aé±−"))).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  start();
} catch {
  wall.remove();
}
