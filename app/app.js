// J PDF on the web: the editor. The one-step tools are in tools.js. Everything happens in this tab; no file leaves it.
import { buildPdf, norm, TEXT_LEADING } from "./pdf-export.js";
import { loadingTask, pictureCanvas, rasterPdf, saveFile, showLimit } from "./browser.js";
import { initTools, openTool } from "./tools.js";

const PDFLib = window.PDFLib;
const S = JSON.parse(document.getElementById("strings").textContent);
const T = S.tools;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, props) => Object.assign(document.createElement(tag), { className: cls || "" }, props);
const svg = (tag, attrs) => {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  return n;
};

const sources = new Map(); // id -> { bytes, pdf, count, editable, signed }
const state = {
  pages: [], // { uid, src, index, rot, items }
  name: "", tool: "select", color: "#1d1d1f", hlColor: "#ffd60a", stamp: null, zoom: 1, // 1 = every page as wide as the column
 
  checked: new Set(), current: null, selected: null, signature: null,
  undo: [], redo: [], dirty: false, busy: false,
};
let nextId = 1;

const readOnly = () => [...sources.values()].some((s) => !s.editable);
const entry = (uid) => state.pages.find((p) => p.uid === uid);

/* ---------- dialogs and notices ---------- */

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 4500);
}

// A small modal. Resolves with the value of the field, true for a plain question, or null when cancelled.
function ask({ title, text = "", input = null, value = "", ok = S.ok }) {
  const d = $("ask");
  $("ask-title").textContent = title;
  $("ask-text").textContent = text;
  $("ask-text").hidden = !text;
  const area = $("ask-area"), pass = $("ask-pass");
  area.hidden = input !== "text";
  pass.hidden = input !== "password";
  const field = input === "password" ? pass : area;
  field.value = value;
  $("ask-ok").textContent = ok;
  d.showModal();
  if (input) field.focus();
  // Answer on submit, not on "close": browsers deliver "close" a frame late, when the next question may already be open.
  return new Promise((done) => {
    d.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const answer = e.submitter?.value === "ok" ? (input ? field.value : true) : null;
      d.close();
      done(answer);
    };
    d.onclose = () => { if (!d.open) done(null); }; // closed with Escape
  });
}

/* ---------- opening files ---------- */

async function readSource(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const task = loadingTask(bytes);
  let cancelled = false;
  task.onPassword = async (update, reason) => {
    const pass = await ask({ title: S.passTitle, text: reason === 2 ? S.passWrong : S.passText.replace("%s", file.name), input: "password" });
    if (pass === null) { cancelled = true; task.destroy(); } else update(pass);
  };
  let pdf;
  try {
    pdf = await task.promise;
  } catch (e) {
    if (!cancelled) toast(S.cannotOpen.replace("%s", file.name));
    return null;
  }
  let editable = true;
  try { await PDFLib.PDFDocument.load(bytes, { updateMetadata: false }); } catch (e) { editable = false; }
  const signed = new TextDecoder("latin1").decode(bytes).includes("/ByteRange");
  return { bytes, pdf, count: pdf.numPages, editable, signed, close: () => task.destroy() };
}

// The web version's limit: so many files and so many pages at once. Blank pages are not files.
function overLimit(pages, morePages, moreFiles) {
  const files = new Set(pages.map((p) => p.src).filter((id) => !sources.get(id).blank)).size;
  return files + moreFiles > T.maxFiles || pages.length + morePages > T.maxPages;
}

async function openFiles(list, append) {
  const files = [...list].filter((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
  if (!files.length) return toast(S.onlyPdf);
  if (state.busy) return;
  append = append && state.pages.length > 0;
  $("app").classList.remove("hub");
  if (!append && state.dirty && !(await ask({ title: S.discardTitle, text: S.discardText, ok: S.discard }))) return;
  if (append && readOnly()) return toast(S.readOnly);
  setBusy(true);
  try {
    let adding = append;
    for (const file of files) {
      const source = await readSource(file);
      if (!source) continue;
      if (overLimit(adding ? state.pages : [], source.count, 1)) { showLimit(); source.close(); break; }
      if (adding && !source.editable) { toast(S.cannotMerge.replace("%s", file.name)); source.close(); continue; }
      if (!adding) reset(file.name.replace(/\.pdf$/i, ""));
      else snapshot();
      const id = nextId++;
      sources.set(id, source);
      for (let i = 0; i < source.count; i++) state.pages.push({ uid: nextId++, src: id, index: i, rot: 0, items: [] });
      adding = true;
      if (!source.editable) break;
    }
  } finally {
    setBusy(false);
    await render();
  }
}

function reset(name) {
  for (const s of sources.values()) s.close();
  sources.clear();
  Object.assign(state, { zoom: 1, pages: [], name, checked: new Set(), current: null, selected: null, undo: [], redo: [], dirty: false });
  $("pages").replaceChildren();
  $("thumbs").replaceChildren();
  $("viewer").scrollTop = 0;
}

/* ---------- history ---------- */

const copy = (pages) => pages.map((p) => ({ ...p, items: p.items.map((i) => ({ ...i })) }));

function snapshot() {
  state.undo.push(copy(state.pages));
  if (state.undo.length > 100) state.undo.shift();
  state.redo = [];
  state.dirty = true;
}

function travel(from, to) {
  if (!from.length) return;
  to.push(copy(state.pages));
  state.pages = from.pop();
  state.selected = null;
  state.checked = new Set([...state.checked].filter(entry));
  state.dirty = true;
  render();
}

/* ---------- pages ---------- */

async function viewportFor(p, scale) {
  const page = await sources.get(p.src).pdf.getPage(p.index + 1);
  return { page, viewport: page.getViewport({ scale, rotation: norm(page.rotate + p.rot) }) };
}

// Every page is fitted to the same column, so a large scan and a letter page sit together.
const column = () => Math.max(Math.min($("viewer").clientWidth - (window.innerWidth < 700 ? 16 : 56), 900), 200);
// Marks are sized for a letter page and grow with larger ones, so they look the same on screen.
const markScale = (node) => Math.min(Math.max(node.viewport.width / node.viewport.scale / 612, 0.6), 4);

const observer = new IntersectionObserver((seen) => {
  for (const s of seen) {
    s.target.visible = s.isIntersecting;
    if (s.isIntersecting) paint(s.target);
    else release(s.target);
  }
}, { root: $("viewer"), rootMargin: "900px 0px" });

function release(node) {
  node.task?.cancel();
  node.painted = "";
  node.canvas.width = node.canvas.height = 0;
}

async function paint(node) {
  const p = entry(node.uid);
  if (!p) return;
  const key = `${p.src}:${p.index}:${p.rot}:${node.viewport.scale}`;
  if (node.painted === key) return;
  node.painted = key;
  node.task?.cancel();
  const { page, viewport } = await viewportFor(p, node.viewport.scale);
  if (node.painted !== key) return;
  // Keep each canvas under ~16 million pixels, the limit on iPhone and iPad.
  const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(16e6 / (viewport.width * viewport.height)));
  const canvas = el("canvas");
  canvas.width = Math.floor(viewport.width * ratio);
  canvas.height = Math.floor(viewport.height * ratio);
  node.task = page.render({ canvas, viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] });
  try { await node.task.promise; } catch (e) { return; }
  if (node.painted !== key) return;
  node.canvas.replaceWith(canvas);
  node.canvas = canvas;
}

function makePage(uid) {
  const node = el("div", "page");
  node.uid = uid;
  node.dataset.uid = uid;
  node.canvas = el("canvas");
  node.hl = svg("svg", { class: "layer hl" });
  node.ink = svg("svg", { class: "layer ink" });
  node.items = el("div", "layer items");
  node.append(node.canvas, node.hl, node.ink, node.items);
  observer.observe(node);
  return node;
}

let rendering = Promise.resolve();
function render() {
  rendering = rendering.then(renderNow).catch((e) => console.error(e));
  return rendering;
}

async function renderNow() {
  const box = $("pages");
  // Show the side panel first: the page width depends on the room it leaves.
  if (state.pages.length) $("app").classList.add("open");
  const nodes = new Map([...box.children].map((n) => [n.uid, n]));
  let previous = null;
  for (const p of state.pages) {
    let node = nodes.get(p.uid);
    nodes.delete(p.uid);
    if (!node) node = makePage(p.uid);
    const { viewport: natural } = await viewportFor(p, 1);
    const viewport = natural.clone({ scale: (column() * state.zoom) / natural.width });
    node.viewport = viewport;
    node.style.width = `${viewport.width}px`;
    node.style.height = `${viewport.height}px`;
    const wanted = previous ? previous.nextSibling : box.firstChild;
    if (wanted !== node) box.insertBefore(node, wanted);
    previous = node;
    overlay(node);
    if (node.visible) paint(node);
  }
  for (const node of nodes.values()) { observer.unobserve(node); release(node); node.remove(); }
  await renderThumbs();
  chrome();
}

/* ---------- marks on screen ---------- */

const toView = (node, point) => node.viewport.convertToViewportPoint(point[0], point[1]);
const toPdf = (node, x, y) => node.viewport.convertToPdfPoint(x, y);

const RECTS = new Set(["hl", "box", "redact"]); // marks dragged from corner to corner

function shape(node, it) {
  let n;
  if (RECTS.has(it.type)) {
    const [ax, ay] = toView(node, it.a), [bx, by] = toView(node, it.b);
    const look = it.type === "box" ? { fill: "none", stroke: it.color, "stroke-width": it.width * node.viewport.scale } : { fill: it.type === "hl" ? it.color : "#000" };
    n = svg("rect", { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(ax - bx), height: Math.abs(ay - by), ...look });
  } else {
    const pts = it.points.length > 1 ? it.points : [it.points[0], it.points[0]];
    n = svg("polyline", { points: pts.map((p) => toView(node, p).join(",")).join(" "), stroke: it.color, "stroke-width": it.width * node.viewport.scale });
  }
  n.dataset.id = it.id;
  return n;
}

function overlay(node) {
  const p = entry(node.uid);
  node.hl.replaceChildren(...p.items.filter((i) => i.type === "hl").map((i) => shape(node, i)));
  // Redactions go last: they cover everything else.
  node.ink.replaceChildren(...["ink", "box", "redact"].flatMap((type) => p.items.filter((i) => i.type === type)).map((i) => shape(node, i)));
  node.items.replaceChildren(...p.items.filter((i) => i.type === "img" || i.type === "text").map((it) => {
    const box = el("div", `item ${it.type}${state.selected === it.id ? " selected" : ""}`);
    box.dataset.id = it.id;
    const [x, y] = toView(node, it.at);
    Object.assign(box.style, { left: `${x}px`, top: `${y}px`, transform: `rotate(${norm(node.viewport.rotation - it.angle)}deg)` });
    if (it.type === "img") {
      Object.assign(box.style, { width: `${it.w * node.viewport.scale}px`, height: `${it.h * node.viewport.scale}px` });
      box.append(el("img", "", { src: it.png, alt: S.signature, draggable: false }));
    } else {
      Object.assign(box.style, { fontSize: `${it.size * node.viewport.scale}px`, lineHeight: TEXT_LEADING, color: it.color });
      box.append(el("span", "", { textContent: it.text }));
    }
    if (state.selected === it.id) {
      box.append(el("button", "del", { type: "button", textContent: "×", title: S.remove, ariaLabel: S.remove }));
      box.append(el("span", "grip", { title: S.resize }));
    }
    return box;
  }));
}

const overlayAll = () => [...$("pages").children].forEach(overlay);

/* ---------- pointer work on a page ---------- */

const local = (node, e) => {
  const r = node.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
};

function track(event, move, end) {
  const target = event.target;
  try { target.setPointerCapture(event.pointerId); } catch (e) { /* the element may be gone */ }
  const onMove = (e) => e.pointerId === event.pointerId && move(e);
  const onUp = (e) => {
    if (e.pointerId !== event.pointerId) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    end(e.type === "pointercancel");
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
}

$("pages").addEventListener("pointerdown", (e) => {
  const node = e.target.closest(".page");
  if (!node || e.button !== 0 || readOnly()) return;
  const p = entry(node.uid);
  const [x, y] = local(node, e);

  if (state.tool === "ink" || RECTS.has(state.tool)) {
    e.preventDefault();
    const it = state.tool === "ink"
      ? { id: nextId++, type: "ink", color: state.color, width: 2 * markScale(node), points: [toPdf(node, x, y)] }
      : { id: nextId++, type: state.tool, color: state.tool === "hl" ? state.hlColor : state.color, width: 2 * markScale(node), a: toPdf(node, x, y), b: toPdf(node, x, y) };
    const layer = state.tool === "hl" ? node.hl : node.ink;
    let live = shape(node, it);
    layer.append(live);
    track(e, (ev) => {
      const at = toPdf(node, ...local(node, ev));
      if (it.type === "ink") it.points = [...it.points, at];
      else it.b = at;
      const next = shape(node, it);
      live.replaceWith(next);
      live = next;
    }, (aborted) => {
      const tiny = RECTS.has(it.type) && (Math.abs(it.a[0] - it.b[0]) < 3 || Math.abs(it.a[1] - it.b[1]) < 3);
      if (!aborted && !tiny) { snapshot(); entry(node.uid).items.push(it); chrome(); }
      overlay(node);
    });
    return;
  }

  if (state.tool !== "select") return;
  const box = e.target.closest(".item");
  if (!box) {
    if (state.selected) { state.selected = null; overlayAll(); }
    return;
  }
  e.preventDefault();
  const id = Number(box.dataset.id);
  if (e.target.classList.contains("del")) return remove(p, id);
  if (state.selected !== id) { state.selected = id; overlayAll(); }
  const it = p.items.find((i) => i.id === id);
  const fresh = node.items.querySelector(`[data-id="${id}"]`);
  const resizing = e.target.classList.contains("grip");
  const [ax, ay] = toView(node, it.at);
  const before = { ...it };
  let moved = false;
  track(e, (ev) => {
    const [nx, ny] = local(node, ev);
    if (!moved && Math.hypot(nx - x, ny - y) < 3) return;
    if (!moved) { moved = true; snapshot(); }
    const item = entry(node.uid).items.find((i) => i.id === id);
    if (resizing) {
      // Grow from the top left corner, along the item's own diagonal.
      const k = Math.max(Math.hypot(nx - ax, ny - ay) / Math.max(Math.hypot(x - ax, y - ay), 1), 0.2);
      if (item.type === "img") { item.w = before.w * k; item.h = before.h * k; }
      else item.size = Math.min(Math.max(before.size * k, 6), 120 * markScale(node));
    } else {
      item.at = toPdf(node, ax + nx - x, ay + ny - y);
    }
    overlay(node);
  }, () => chrome());
  fresh?.focus();
});

// Tools that act on a tap use "click", so that scrolling on a phone never places anything.
$("pages").addEventListener("click", async (e) => {
  const node = e.target.closest(".page");
  if (!node || readOnly()) return;
  const p = entry(node.uid);
  const [x, y] = local(node, e);
  const hit = e.target.closest("[data-id]:not(.page)");

  if (state.tool === "erase" && hit) return remove(p, Number(hit.dataset.id));
  if (state.tool === "text") {
    const at = toPdf(node, x, y), angle = node.viewport.rotation;
    const text = await ask({ title: S.textTitle, input: "text", ok: S.add });
    if (!text?.trim()) return;
    snapshot();
    const it = { id: nextId++, type: "text", at, angle, size: 14 * markScale(node), color: state.color, text: text.trimEnd() };
    entry(node.uid).items.push(it);
    select(it.id);
  }
  const stamp = state.tool === "sign" ? state.signature : state.tool === "image" ? state.stamp : null;
  if (stamp) {
    const sig = stamp;
    const scale = node.viewport.scale;
    const w = (state.tool === "sign" ? 170 : 240) * markScale(node), h = (w * sig.height) / sig.width;
    snapshot();
    const it = { id: nextId++, type: "img", png: sig.png, angle: node.viewport.rotation, w, h, at: toPdf(node, x - (w * scale) / 2, y - (h * scale) / 2) };
    entry(node.uid).items.push(it);
    select(it.id);
  }
});

$("pages").addEventListener("dblclick", async (e) => {
  const box = e.target.closest(".item.text");
  if (!box || state.tool !== "select" || readOnly()) return;
  const node = box.closest(".page");
  const id = Number(box.dataset.id);
  const old = entry(node.uid).items.find((i) => i.id === id);
  const text = await ask({ title: S.textTitle, input: "text", value: old.text });
  if (text === null) return;
  if (!text.trim()) return remove(entry(node.uid), id);
  snapshot();
  entry(node.uid).items.find((i) => i.id === id).text = text.trimEnd();
  overlay(node);
});

function select(id) {
  state.selected = id;
  setTool("select");
  overlayAll();
  chrome();
}

function remove(p, id) {
  snapshot();
  const live = entry(p.uid);
  live.items = live.items.filter((i) => i.id !== id);
  state.selected = null;
  overlayAll();
  chrome();
}

/* ---------- thumbnails and page actions ---------- */

async function renderThumbs() {
  const list = $("thumbs");
  const known = new Map([...list.children].map((n) => [n.uid, n]));
  let previous = null;
  for (const [i, p] of state.pages.entries()) {
    let li = known.get(p.uid);
    known.delete(p.uid);
    if (!li) {
      li = el("li", "thumb", { draggable: !readOnly() });
      li.uid = p.uid;
      const go = el("button", "go", { type: "button" });
      go.append(el("canvas"));
      const check = el("input", "", { type: "checkbox" });
      const label = el("label");
      label.append(check, el("span"));
      li.append(go, label);
    }
    li.querySelector("span").textContent = i + 1;
    li.querySelector("input").checked = state.checked.has(p.uid);
    li.querySelector("input").ariaLabel = S.selectPage.replace("%s", i + 1);
    li.querySelector(".go").ariaLabel = S.goPage.replace("%s", i + 1);
    li.classList.toggle("current", state.current === p.uid);
    const wanted = previous ? previous.nextSibling : list.firstChild;
    if (wanted !== li) list.insertBefore(li, wanted);
    previous = li;
    if (li.key !== `${p.rot}`) { li.key = `${p.rot}`; thumbObserver.unobserve(li); thumbObserver.observe(li); }
  }
  for (const li of known.values()) { thumbObserver.unobserve(li); li.remove(); }
}

const thumbObserver = new IntersectionObserver(async (seen) => {
  for (const { target: li, isIntersecting } of seen) {
    const p = entry(li.uid);
    if (!isIntersecting || !p || li.drawn === li.key) continue;
    li.drawn = li.key;
    const base = await viewportFor(p, 1);
    const viewport = base.page.getViewport({ scale: 200 / Math.max(base.viewport.width, base.viewport.height), rotation: base.viewport.rotation });
    const canvas = el("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    try { await base.page.render({ canvas, viewport }).promise; } catch (e) { li.drawn = ""; continue; }
    li.querySelector("canvas").replaceWith(canvas);
  }
}, { root: $("side"), rootMargin: "400px 0px" });

$("thumbs").addEventListener("click", (e) => {
  const li = e.target.closest(".thumb");
  if (!li || !e.target.closest(".go")) return;
  document.querySelector(`.page[data-uid="${li.uid}"]`)?.scrollIntoView({ block: "start" });
  setCurrent(li.uid);
  if (window.innerWidth < 700) $("app").classList.remove("side-open");
});

$("thumbs").addEventListener("change", (e) => {
  const li = e.target.closest(".thumb");
  if (e.target.checked) state.checked.add(li.uid);
  else state.checked.delete(li.uid);
  chrome();
});

let dragged = null;
$("thumbs").addEventListener("dragstart", (e) => {
  dragged = e.target.closest(".thumb")?.uid ?? null;
  e.dataTransfer.setData("text/plain", String(dragged));
});
$("thumbs").addEventListener("dragover", (e) => { if (dragged !== null) e.preventDefault(); });
$("thumbs").addEventListener("drop", (e) => {
  const li = e.target.closest(".thumb");
  e.preventDefault();
  e.stopPropagation();
  if (!li || dragged === null || li.uid === dragged) return;
  const from = state.pages.findIndex((p) => p.uid === dragged), to = state.pages.findIndex((p) => p.uid === li.uid);
  snapshot();
  const [moved] = state.pages.splice(from, 1);
  state.pages.splice(to, 0, moved);
  render();
});
$("thumbs").addEventListener("dragend", () => (dragged = null));

// The pages an action applies to: the ticked ones, otherwise the one on screen.
const targets = () => {
  const ticked = state.pages.filter((p) => state.checked.has(p.uid));
  return ticked.length ? ticked : state.pages.filter((p) => p.uid === state.current);
};

function setCurrent(uid) {
  state.current = uid;
  for (const li of $("thumbs").children) li.classList.toggle("current", li.uid === uid);
  chrome();
}

let scrollWait = false;
$("viewer").addEventListener("scroll", () => {
  if (scrollWait) return;
  scrollWait = true;
  requestAnimationFrame(() => {
    scrollWait = false;
    const top = $("viewer").getBoundingClientRect().top + $("viewer").clientHeight / 3;
    const node = [...$("pages").children].find((n) => n.getBoundingClientRect().bottom > top);
    if (node && node.uid !== state.current) setCurrent(node.uid);
  });
}, { passive: true });

function rotate() {
  const pages = targets();
  if (!pages.length) return;
  snapshot();
  for (const p of pages) p.rot = norm(p.rot + 90);
  render();
}

function removePages() {
  const gone = new Set(targets().map((p) => p.uid));
  if (!gone.size) return;
  if (gone.size >= state.pages.length) return toast(S.keepOne);
  snapshot();
  state.pages = state.pages.filter((p) => !gone.has(p.uid));
  state.checked.clear();
  if (gone.has(state.current)) state.current = state.pages[0].uid;
  render();
}

function move(step) {
  const moving = new Set(targets().map((p) => p.uid));
  const pages = [...state.pages];
  const order = step < 0 ? pages.map((_, i) => i) : pages.map((_, i) => pages.length - 1 - i);
  let changed = false;
  for (const i of order) {
    const j = i + step;
    if (!moving.has(pages[i].uid) || j < 0 || j >= pages.length || moving.has(pages[j].uid)) continue;
    [pages[i], pages[j]] = [pages[j], pages[i]];
    changed = true;
  }
  if (!changed) return;
  snapshot();
  state.pages = pages;
  render();
}

/* ---------- saving ---------- */

// For characters the built-in PDF font cannot write (emoji, Japanese, …): draw the text and embed the picture.
function rasterText(it) {
  const scale = 4, lines = it.text.split("\n");
  const canvas = el("canvas"), ctx = canvas.getContext("2d");
  const font = `${it.size * scale}px Helvetica, Arial, sans-serif`;
  ctx.font = font;
  const width = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
  const height = lines.length * it.size * TEXT_LEADING * scale;
  canvas.width = Math.ceil(width);
  canvas.height = Math.ceil(height);
  Object.assign(ctx, { font, fillStyle: it.color, textBaseline: "alphabetic" });
  lines.forEach((l, n) => ctx.fillText(l, 0, it.size * scale * (0.9 + n * TEXT_LEADING)));
  return { png: canvas.toDataURL("image/png"), width: canvas.width / scale, height: canvas.height / scale };
}

const redacted = (pages) => pages.some((p) => p.items.some((i) => i.type === "redact"));

// The PDF for these pages. With redactions, every page becomes a picture, so nothing hidden travels along.
async function produce(pages) {
  const bytes = await buildPdf(PDFLib, { pages, sources, rasterText });
  if (!redacted(pages)) return bytes;
  return rasterPdf(PDFLib, bytes, { dpi: 180, boxes: (i) => pages[i].items.filter((it) => it.type === "redact").map((it) => [it.a, it.b]) });
}

async function download(pages, suffix) {
  if (state.busy || readOnly() || !pages.length) return false;
  setBusy(true);
  try {
    saveFile(`${state.name}-${suffix}.pdf`, await produce(pages));
    return true;
  } catch (e) {
    console.error(e);
    toast(S.saveFailed);
    return false;
  } finally {
    setBusy(false);
  }
}

async function save() {
  if (await download(state.pages, S.suffixEdited)) { state.dirty = false; toast(redacted(state.pages) ? T.redacted : S.saved); }
}

async function extract() {
  const pages = state.pages.filter((p) => state.checked.has(p.uid));
  if (!pages.length) return toast(S.tickFirst);
  if (await download(pages, S.suffixPages)) toast(S.extracted.replace("%s", pages.length));
}

/* ---------- signature ---------- */

const SAVED = "jpdf-signature";
const pad = $("sig-pad"), ink = pad.getContext("2d", { willReadFrequently: true });
let drawn = false;

const stored = () => { try { return localStorage.getItem(SAVED); } catch (e) { return null; } };
const loadImage = (src) => new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail; i.src = src; });

function clearPad() {
  ink.clearRect(0, 0, pad.width, pad.height);
  drawn = false;
  $("sig-ok").disabled = true;
}

async function showOnPad(src) {
  const img = await loadImage(src);
  clearPad();
  const k = Math.min(pad.width / img.width, pad.height / img.height, 4);
  ink.drawImage(img, (pad.width - img.width * k) / 2, (pad.height - img.height * k) / 2, img.width * k, img.height * k);
  drawn = true;
  $("sig-ok").disabled = false;
}

pad.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const at = (ev) => {
    const r = pad.getBoundingClientRect();
    return [((ev.clientX - r.left) * pad.width) / r.width, ((ev.clientY - r.top) * pad.height) / r.height];
  };
  Object.assign(ink, { lineWidth: 5, lineCap: "round", lineJoin: "round", strokeStyle: "#10204a" });
  let last = at(e);
  const stroke = (to) => {
    ink.beginPath();
    ink.moveTo(...last);
    ink.lineTo(...to);
    ink.stroke();
    last = to;
    drawn = true;
    $("sig-ok").disabled = false;
  };
  stroke([last[0] + 0.1, last[1]]);
  track(e, (ev) => stroke(at(ev)), () => {});
});

// Cuts the empty border off the drawing.
function trimmed() {
  const { data, width, height } = ink.getImageData(0, 0, pad.width, pad.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  if (x1 < 0) return null;
  const out = el("canvas");
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext("2d").drawImage(pad, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return { png: out.toDataURL("image/png"), width: out.width, height: out.height };
}

$("sig-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    await showOnPad(url);
    // A photo of a signature on paper: make the paper see-through.
    const img = ink.getImageData(0, 0, pad.width, pad.height);
    for (let i = 0; i < img.data.length; i += 4) {
      const light = (img.data[i] + img.data[i + 1] + img.data[i + 2]) / 3;
      if (light > 200) img.data[i + 3] = 0;
      else if (light > 150) img.data[i + 3] = Math.min(img.data[i + 3], (200 - light) * 5);
    }
    ink.putImageData(img, 0, 0);
  } catch (err) {
    toast(S.badImage);
  } finally {
    URL.revokeObjectURL(url);
  }
});

async function openSignature() {
  clearPad();
  const saved = stored();
  $("sig-remember").checked = !!saved;
  $("sig-forget").hidden = !saved;
  $("sig").showModal();
  if (saved) await showOnPad(saved).catch(() => {});
}

function signatureDone(use) {
  if (!use || !drawn) return setTool(state.signature ? "sign" : "select");
  const sig = trimmed();
  if (!sig) return setTool("select");
  state.signature = sig;
  try {
    if ($("sig-remember").checked) localStorage.setItem(SAVED, sig.png);
    else localStorage.removeItem(SAVED);
  } catch (e) { /* storage turned off: the signature lasts until the tab closes */ }
  setTool("sign");
  toast(S.placeSignature);
}
// Answered on submit, like the other boxes; "cancel" is the Escape key.
$("sig").querySelector("form").addEventListener("submit", (e) => {
  e.preventDefault();
  $("sig").close();
  signatureDone(e.submitter?.value === "ok");
});
$("sig").addEventListener("cancel", () => signatureDone(false));
$("sig-clear").addEventListener("click", clearPad);
$("sig-forget").addEventListener("click", () => {
  try { localStorage.removeItem(SAVED); } catch (e) {}
  state.signature = null;
  $("sig-remember").checked = false;
  $("sig-forget").hidden = true;
  clearPad();
});

/* ---------- pictures and blank pages ---------- */

function pickStamp() {
  const input = $("stamp-file");
  input.value = "";
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const canvas = await pictureCanvas(file, 2000);
      const png = canvas.toDataURL(file.type === "image/jpeg" ? "image/jpeg" : "image/png", 0.9);
      state.stamp = { png, width: canvas.width, height: canvas.height };
      setTool("image");
      toast(T.image_hint);
    } catch (e) {
      toast(S.badImage);
    }
  };
  input.click();
}

// A white page after the one on screen, the same size.
async function addBlank() {
  const at = state.pages.findIndex((p) => p.uid === (state.current ?? state.pages.at(-1)?.uid));
  if (at < 0 || state.busy || readOnly()) return;
  if (overLimit(state.pages, 1, 0)) return showLimit();
  const { viewport } = await viewportFor(state.pages[at], 1);
  const doc = await PDFLib.PDFDocument.create();
  doc.addPage([viewport.width, viewport.height]).drawText(" ", { size: 1 });
  const source = { ...(await readSource(new File([await doc.save()], "blank.pdf"))), blank: true };
  snapshot();
  const id = nextId++;
  sources.set(id, source);
  const page = { uid: nextId++, src: id, index: 0, rot: 0, items: [] };
  state.pages.splice(at + 1, 0, page);
  await render();
  document.querySelector(`.page[data-uid="${page.uid}"]`)?.scrollIntoView({ block: "start" });
  setCurrent(page.uid);
}

/* ---------- toolbar ---------- */

function setTool(tool) {
  state.tool = tool;
  $("app").dataset.tool = tool;
  for (const b of document.querySelectorAll("[data-tool]:not(#app)")) b.setAttribute("aria-pressed", b.dataset.tool === tool);
  $("colors").hidden = !["ink", "text", "box"].includes(tool);
  $("hl-colors").hidden = tool !== "hl";
  if (tool !== "select" && state.selected) { state.selected = null; overlayAll(); }
}

function setBusy(on) {
  state.busy = on;
  $("busy").hidden = !on;
  chrome();
}

function chrome() {
  const open = state.pages.length > 0, edit = open && !readOnly() && !state.busy;
  $("app").classList.toggle("open", open);
  $("name").textContent = open ? state.name : "";
  for (const id of ["blank", "add", "rotate", "delete", "up", "down", "extract", "save"]) $(id).disabled = !edit;
  for (const b of document.querySelectorAll("button[data-tool]")) b.disabled = !edit;
  $("undo").disabled = !edit || !state.undo.length;
  $("redo").disabled = !edit || !state.redo.length;
  $("extract").disabled = !edit || !state.checked.size;
  for (const id of ["zoom-in", "zoom-out"]) $(id).disabled = !open;
  const banner = !open ? "" : readOnly() ? S.readOnly : [...sources.values()].some((s) => s.signed) ? S.signedWarning : "";
  $("banner").textContent = banner;
  $("banner").hidden = !banner;
}

async function zoom(factor) {
  const viewer = $("viewer");
  const ratio = viewer.scrollTop / (viewer.scrollHeight || 1);
  state.zoom = Math.min(Math.max(state.zoom * factor, 0.4), 4);
  await render();
  viewer.scrollTop = ratio * viewer.scrollHeight;
}

const pick = (append) => {
  const input = $("file");
  input.value = "";
  input.onchange = () => openFiles(input.files, append);
  input.click();
};

$("open").addEventListener("click", () => pick(false));
$("start").addEventListener("click", () => pick(false));
$("add").addEventListener("click", () => pick(true));
$("save").addEventListener("click", save);
$("extract").addEventListener("click", extract);
$("rotate").addEventListener("click", rotate);
$("delete").addEventListener("click", removePages);
$("up").addEventListener("click", () => move(-1));
$("down").addEventListener("click", () => move(1));
$("undo").addEventListener("click", () => travel(state.undo, state.redo));
$("redo").addEventListener("click", () => travel(state.redo, state.undo));
$("zoom-in").addEventListener("click", () => zoom(1.2));
$("zoom-out").addEventListener("click", () => zoom(1 / 1.2));
$("side-toggle").addEventListener("click", () => $("app").classList.toggle("side-open"));
$("blank").addEventListener("click", addBlank);
$("tools-btn").addEventListener("click", () => $("app").classList.toggle("hub"));

for (const b of document.querySelectorAll("button[data-tool]")) {
  b.addEventListener("click", () => {
    const tool = b.dataset.tool;
    setTool(tool);
    if (tool === "sign") openSignature();
    else if (tool === "image") pickStamp();
    else if (tool === "redact") toast(T.redact_hint);
  });
}
for (const [box, key] of [["colors", "color"], ["hl-colors", "hlColor"]]) {
  $(box).addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    state[key] = b.value;
    for (const other of $(box).children) other.setAttribute("aria-pressed", other === b);
  });
}

window.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  const mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
  if (mod && key === "z") { e.preventDefault(); e.shiftKey ? travel(state.redo, state.undo) : travel(state.undo, state.redo); }
  else if (mod && key === "s") { e.preventDefault(); if (state.pages.length) save(); }
  else if (mod && key === "o") { e.preventDefault(); pick(false); }
  else if ((key === "delete" || key === "backspace") && state.selected) {
    const p = state.pages.find((pg) => pg.items.some((i) => i.id === state.selected));
    if (p) { e.preventDefault(); remove(p, state.selected); }
  }
});

window.addEventListener("dragover", (e) => { if (dragged === null) e.preventDefault(); });
window.addEventListener("drop", (e) => {
  if (dragged !== null) return;
  e.preventDefault();
  if (!e.dataTransfer.files.length) return;
  if ($("tool").open) tools.drop(e.dataTransfer.files);
  else openFiles(e.dataTransfer.files, false);
});
// Fit again when the window changes or the phone is turned.
let resizeWait, lastWidth = window.innerWidth;
window.addEventListener("resize", () => {
  clearTimeout(resizeWait);
  resizeWait = setTimeout(() => {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    if (state.pages.length) render();
  }, 200);
});
window.addEventListener("beforeunload", (e) => { if (state.dirty) e.preventDefault(); });

const tools = initTools({
  // Editor tools asked for from the menu: use the open document, or ask for one first.
  enter(tool) {
    const start = () => {
      $("app").classList.remove("hub");
      if (!state.pages.length || readOnly()) return;
      setTool(tool);
      if (tool === "sign") openSignature();
      else if (tool === "redact") toast(T.redact_hint);
    };
    if (state.pages.length) return start();
    const input = $("file");
    input.value = "";
    input.onchange = () => openFiles(input.files, false).then(start);
    input.click();
  },
  async current() {
    if (!state.pages.length || readOnly()) return null;
    return { name: `${state.name}.pdf`, bytes: new Uint8Array(await produce(state.pages)) };
  },
}, T);

setTool("select");
chrome();
$("app").classList.add("ready");
// A link such as /app/#compress opens that tool.
if (location.hash.length > 1) openTool(location.hash.slice(1));
