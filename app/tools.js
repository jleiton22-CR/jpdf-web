// The one-step tools: pick files, set options, get a new file. The work itself is in ops.js.
import * as ops from "./ops.js";
import { drop, newCanvas, pictureCanvas, rasterPdf, reencoder, renderPage, saveFile, showLimit, toBytes, withPdf } from "./browser.js";

const PDFLib = window.PDFLib;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, props) => Object.assign(document.createElement(tag), { className: cls || "" }, props);
const fill = (text, ...values) => values.reduce((t, v) => t.replace("%s", v), text);
const size = (bytes) => (bytes < 1e6 ? `${Math.max(Math.round(bytes / 1e3), 1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
const MM = 72 / 25.4;
const PDF = "application/pdf,.pdf";
const IMAGES = "image/jpeg,image/png,image/webp,image/heic";

let S, editor;
let tool = null;     // the open tool
let files = [];      // [{ name, bytes?, blob? }]
let controls = {};   // field name -> input
let run = 0;         // changes when the panel is reused, so late results are dropped
let fromEditor = false;
let pictures = [];   // blob URLs shown in the panel

const forget = () => pictures.splice(0).forEach((url) => URL.revokeObjectURL(url));

/* ---------- field kinds ---------- */

const select = (name, options, value = options[0]) => ({ name, type: "select", options, value });
const number = (name, value, min = 0, max = 999, show) => ({ name, type: "number", value, min, max, show });

/* ---------- helpers for results ---------- */

const pdfOut = (suffix, bytes) => ({ name: `${base()}-${S.suffix[suffix]}.pdf`, bytes, type: "application/pdf" });
const base = () => (files[0]?.name ?? "documento").replace(/\.[^.]*$/, "");
const progress = (n, total) => status(fill(S.progress, n, total));

// Several files travel together in a zip.
function bundle(list, suffix) {
  if (list.length === 1) return list[0];
  return { name: `${base()}-${S.suffix[suffix]}.zip`, bytes: ops.zip(list), type: "application/zip" };
}

function textPicture(text, color, weight = "bold") {
  const canvas = newCanvas(1, 1), font = `${weight} 200px Helvetica, Arial, sans-serif`;
  canvas.getContext("2d").font = font;
  canvas.width = Math.ceil(canvas.getContext("2d").measureText(text).width) || 1;
  canvas.height = 260;
  const ctx = canvas.getContext("2d");
  Object.assign(ctx, { font, fillStyle: color, textBaseline: "middle" });
  ctx.fillText(text, 0, 130);
  return canvas.toDataURL("image/png");
}

/* ---------- the tools ---------- */

const watermarkOptions = async (v) => ({
  text: v.text.trim(), image: v.logo ? await toBytes(await pictureCanvas(v.logo, 1600), "image/png") : null,
  size: Number(v.scale), color: v.color, opacity: Number(v.opacity) / 100, style: v.style, position: v.position,
});
const numberFormats = () => ({ n: "{n}", n_of: "{n} / {total}", page_n: S.fmt_page_n, page_of: S.fmt_page_of });
const numberOptions = (v) => ({ position: v.place.replace("_", "-"), format: numberFormats()[v.numbering], start: Number(v.start), from: Number(v.from) });
const margins = (v) => ({ top: v.top * MM, bottom: v.bottom * MM, left: v.left * MM, right: v.right * MM });

async function photo(file, look) {
  const canvas = await pictureCanvas(file.blob, 2400);
  if (look && look !== "color") {
    const ctx = canvas.getContext("2d");
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = image.data;
    for (let i = 0; i < d.length; i += 4) {
      let grey = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      // Paper photos are dull: push light areas to white and ink to black.
      if (look === "bw") grey = Math.min(Math.max((grey - 95) * 2.2, 0), 255);
      d[i] = d[i + 1] = d[i + 2] = grey;
    }
    ctx.putImageData(image, 0, 0);
  }
  const png = file.blob.type === "image/png" && !look;
  const out = { bytes: await toBytes(canvas, png ? "image/png" : "image/jpeg", 0.88), type: png ? "png" : "jpg", width: canvas.width, height: canvas.height };
  drop(canvas);
  return out;
}

async function picturesToPdf(v, suffix) {
  const images = [];
  for (const [i, file] of files.entries()) {
    progress(i + 1, files.length);
    images.push(await photo(file, v.look).catch(() => { throw new Error("image"); }));
  }
  return pdfOut(suffix, await ops.imagesToPdf(PDFLib, images, { size: v.size, margin: Number(v.margin ?? 0) }));
}

async function compare() {
  const open = (file, use) => withPdf(file.bytes, use);
  return open(files[0], (before) => open(files[1], async (after) => {
    const total = Math.max(before.numPages, after.numPages), report = [], nodes = [];
    let changed = 0;
    for (let n = 1; n <= total; n++) {
      progress(n, total);
      if (n > before.numPages || n > after.numPages) {
        changed++;
        nodes.push(el("p", "", { textContent: fill(S.only_one, n) }));
        continue;
      }
      const pa = await before.getPage(n), pb = await after.getPage(n);
      const a = await renderPage(pa, 1000 / pa.getViewport({ scale: 1 }).width);
      const b = await renderPage(pb, 1000 / pb.getViewport({ scale: 1 }).width);
      const width = a.canvas.width, height = Math.max(a.canvas.height, b.canvas.height);
      const pixels = (source) => {
        const c = newCanvas(width, height), ctx = c.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(source, 0, 0);
        const data = ctx.getImageData(0, 0, width, height);
        drop(c);
        return data;
      };
      const one = pixels(a.canvas), two = pixels(b.canvas);
      let different = 0;
      for (let i = 0; i < two.data.length; i += 4) {
        const delta = Math.abs(one.data[i] - two.data[i]) + Math.abs(one.data[i + 1] - two.data[i + 1]) + Math.abs(one.data[i + 2] - two.data[i + 2]);
        if (delta > 90) {
          different++;
          two.data[i] = 217; two.data[i + 1] = 45; two.data[i + 2] = 32;
        }
      }
      drop(a.canvas); drop(b.canvas);
      nodes.push(el("p", "", { textContent: fill(different ? S.differs : S.same, n) }));
      if (!different) continue;
      changed++;
      const canvas = newCanvas(width, height);
      canvas.getContext("2d").putImageData(two, 0, 0);
      const bytes = await toBytes(canvas, "image/jpeg", 0.85);
      drop(canvas); // live canvases would fill an iPhone's memory on a long document
      report.push({ bytes, type: "jpg", width, height });
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
      pictures.push(url);
      nodes.push(el("img", "", { src: url, alt: fill(S.differs, n) }));
    }
    const result = { message: fill(S.compare_done, changed, total), nodes };
    if (report.length) result.offer = { label: S.report, file: pdfOut("compare", await ops.imagesToPdf(PDFLib, report)) };
    return result;
  }));
}

const TOOLS = {
  merge: { multiple: true, min: 2, run: async () => ({ file: pdfOut("merge", await ops.merge(PDFLib, files.map((f) => f.bytes))) }) },
  split: {
    fields: () => [select("mode", ["ranges", "every", "each"]), { name: "ranges", type: "text", value: "1", show: (v) => v.mode === "ranges" }, number("every", 2, 1, 999, (v) => v.mode === "every")],
    async run(v) {
      const count = (await PDFLib.PDFDocument.load(files[0].bytes, { updateMetadata: false })).getPageCount();
      let groups;
      try {
        groups = v.mode === "ranges" ? ops.parseRanges(v.ranges, count) : ops.chunks(count, v.mode === "each" ? 1 : Math.max(Math.floor(v.every), 1));
      } catch (e) { throw Object.assign(e, { pages: count }); }
      const parts = await ops.split(PDFLib, files[0].bytes, groups);
      return { file: bundle(parts.map((bytes, i) => ({ name: `${base()}-${S.suffix.split}-${i + 1}.pdf`, bytes, type: "application/pdf" })), "split") };
    },
  },
  rotate: {
    fields: () => [select("turn", ["90", "180", "270"])],
    preview: (v, bytes) => ops.rotateAll(PDFLib, bytes, Number(v.turn)),
    run: async (v) => ({ file: pdfOut("rotate", await ops.rotateAll(PDFLib, files[0].bytes, Number(v.turn))) }),
  },
  compress: {
    fields: () => [select("level", ["light", "medium", "strong", "pictures"], "medium")],
    async run(v) {
      const before = files[0].bytes;
      const pictures = v.level === "pictures";
      let after;
      if (pictures) after = await rasterPdf(PDFLib, before, { dpi: 100, quality: 0.6, onPage: progress });
      else {
        const [side, quality] = { light: [2200, 0.8], medium: [1600, 0.65], strong: [1100, 0.5] }[v.level];
        after = (await ops.compressImages(PDFLib, before, reencoder(side, quality))).bytes;
      }
      // Never hand back a file that is not worth it.
      if (after.length > before.length * 0.97) return { message: pictures ? S.no_gain : S.no_gain_try };
      const gain = `${Math.round((1 - after.length / before.length) * 100)}%`;
      return { file: pdfOut("compress", after), message: fill(S.smaller, gain, size(before.length), size(after.length)) + (pictures ? ` ${S.text_lost}` : "") };
    },
  },
  repair: {
    note: "repair_note",
    async run() {
      const bytes = await ops.repair(PDFLib, files[0].bytes);
      return within(bytes, () => ({ file: pdfOut("repair", bytes) }));
    },
  },
  jpg2pdf: {
    accept: IMAGES, multiple: true,
    fields: () => [select("size", ["fit", "a4", "letter"]), select("margin", ["0", "24", "48"])],
    run: async (v) => ({ file: await picturesToPdf(v, "jpg2pdf") }),
  },
  scan: {
    accept: "image/*", multiple: true, camera: true,
    fields: () => [select("look", ["color", "gray", "bw"]), select("size", ["a4", "letter", "fit"])],
    run: async (v) => ({ file: await picturesToPdf(v, "scan") }),
  },
  pdf2jpg: {
    fields: () => [select("dpi", ["96", "150", "300"], "150")],
    run: (v) => withPdf(files[0].bytes, async (pdf) => {
      const list = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        progress(n, pdf.numPages);
        const { canvas } = await renderPage(await pdf.getPage(n), Number(v.dpi) / 72);
        list.push({ name: `${base()}-${S.suffix.pdf2jpg}-${n}.jpg`, bytes: await toBytes(canvas), type: "image/jpeg" });
        drop(canvas);
      }
      return { file: bundle(list, "pdf2jpg") };
    }),
  },
  pdf2text: {
    fields: () => [select("format", ["txt", "md"])],
    run: (v) => withPdf(files[0].bytes, async (pdf) => {
      const pages = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        progress(n, pdf.numPages);
        pages.push(await (await pdf.getPage(n)).getTextContent());
      }
      const text = ops.toText(pages, v.format === "md");
      if (!text) return { message: S.no_text };
      return { text, name: `${base()}.${v.format}`, type: v.format === "md" ? "text/markdown" : "text/plain" };
    }),
  },
  forms: {
    async fields() {
      const list = await ops.listFields(PDFLib, files[0].bytes);
      if (!list.length) throw new Error("nofields");
      const inputs = list.map((f, i) => ({
        name: `field${i}`, field: f.name, label: f.page ? `${f.name} · ${fill(S.page, f.page)}` : f.name,
        type: f.kind === "check" ? "checkbox" : f.kind === "choice" ? "select" : f.multiline ? "area" : "text",
        options: f.kind === "choice" ? ["", ...f.options] : undefined, plain: true, value: f.value,
      }));
      return [...inputs, { name: "flatten", type: "checkbox", value: false }];
    },
    async run(v, fields) {
      if (!fields.length) throw new Error("nofields");
      const values = Object.fromEntries(fields.filter((f) => f.field !== undefined).map((f) => [f.field, v[f.name]]));
      return { file: pdfOut("forms", await ops.fillFields(PDFLib, files[0].bytes, values, { flatten: v.flatten })) };
    },
  },
  watermark: {
    fields: () => [
      { name: "text", type: "text", value: S.watermark_text }, { name: "logo", type: "file", accept: IMAGES },
      select("style", ["diagonal", "straight", "mosaic"]), select("position", ["middle", "top", "bottom"]),
      number("scale", 70, 5, 100), { name: "color", type: "color", value: "#d92d20" }, number("opacity", 30, 5, 100),
    ],
    ready: (v) => v.text.trim() || v.logo,
    preview: async (v, bytes) => ops.watermark(PDFLib, bytes, await watermarkOptions(v), textPicture),
    run: async (v) => ({ file: pdfOut("watermark", await ops.watermark(PDFLib, files[0].bytes, await watermarkOptions(v), textPicture)) }),
  },
  numbers: {
    fields: () => [
      select("place", ["bottom_center", "bottom_right", "bottom_left", "top_center", "top_right", "top_left"]),
      select("numbering", ["n", "n_of", "page_n", "page_of"]), number("start", 1, 0, 99999), number("from", 1, 1, 99999),
    ],
    preview: (v, bytes) => ops.pageNumbers(PDFLib, bytes, numberOptions(v), textPicture),
    previewPage: (v) => Number(v.from) || 1,
    run: async (v) => ({ file: pdfOut("numbers", await ops.pageNumbers(PDFLib, files[0].bytes, numberOptions(v), textPicture)) }),
  },
  crop: {
    note: "crop_note",
    fields: () => ["top", "bottom", "left", "right"].map((n) => number(n, 10, 0, 500)),
    preview: (v, bytes) => ops.crop(PDFLib, bytes, margins(v)),
    run: async (v) => ({ file: pdfOut("crop", await ops.crop(PDFLib, files[0].bytes, margins(v))) }),
  },
  protect: {
    note: "protect_note",
    fields: () => [{ name: "password", type: "password", value: "" }, { name: "password2", type: "password", value: "" }],
    async run(v) {
      if (v.password.length < 4) return { message: S.short_password };
      if (!/^[\x20-\x7e]+$/.test(v.password)) return { message: S.plain_password };
      if (v.password !== v.password2) return { message: S.mismatch };
      return { file: pdfOut("protect", await ops.protect(PDFLib, files[0].bytes, v.password)) };
    },
  },
  unlock: {
    note: "unlock_note",
    fields: () => [{ name: "password", type: "password", value: "" }],
    async run(v) {
      const state = await ops.lockState(PDFLib, files[0].bytes);
      if (state === "open") return { message: S.not_locked };
      try {
        const bytes = await ops.unlock(PDFLib, files[0].bytes, v.password);
        return await within(bytes, () => ({ file: pdfOut("unlock", bytes) }));
      } catch (e) {
        if (/password|NEEDS/i.test(e.message)) return { message: S.wrong_password };
        throw e;
      }
    },
  },
  compare: { multiple: true, min: 2, max: 2, note: "compare_note", run: compare },
};

// These open the editor with one of its tools ready.
const IN_EDITOR = { organize: "select", edit: "select", sign: "sign", redact: "redact" };

/* ---------- the panel ---------- */

const status = (text) => {
  $("tool-status").textContent = text;
  $("tool-status").hidden = !text;
};

const values = () => Object.fromEntries(Object.entries(controls).map(([name, c]) => [name, c.type === "checkbox" ? c.checked : c.type === "file" ? c.files[0] ?? null : c.value]));
let specs = [];

function control(spec) {
  const label = el("label", spec.type === "checkbox" ? "check" : "field");
  const text = el("span", "", { textContent: spec.label ?? S[`f_${spec.name}`] });
  let input;
  if (spec.type === "select") {
    input = el("select");
    for (const o of spec.options) input.append(new Option(spec.plain ? o : S[`o_${o}`], o));
    input.value = spec.value;
  } else if (spec.type === "area") input = el("textarea", "", { rows: 2, value: spec.value });
  else {
    input = el("input", "", { type: spec.type });
    if (spec.type === "checkbox") input.checked = spec.value;
    else if (spec.type === "file") input.accept = spec.accept;
    else input.value = spec.value;
    if (spec.type === "number") Object.assign(input, { min: spec.min, max: spec.max, inputMode: "numeric" });
    if (spec.type === "password") input.autocomplete = "new-password";
  }
  label.append(...(spec.type === "checkbox" ? [input, text] : [text, input]));
  controls[spec.name] = input;
  label.dataset.name = spec.name;
  spec.node = label;
  return label;
}

const shown = () => {
  const v = values();
  for (const spec of specs) if (spec.show) spec.node.hidden = !spec.show(v);
};

async function buildFields() {
  const mine = run, box = $("tool-fields");
  controls = {};
  specs = [];
  box.replaceChildren();
  if (!tool.fields || (tool.dynamic && !files.length)) return;
  const list = await tool.fields();
  if (mine !== run) return;
  specs = list;
  box.append(...specs.map(control));
  shown();
}

function listFiles() {
  const list = $("tool-files");
  list.replaceChildren(...files.map((file, i) => {
    const li = el("li");
    li.append(el("span", "", { textContent: `${file.name} · ${size(file.bytes?.length ?? file.blob.size)}` }));
    const button = (text, title, on) => li.append(el("button", "b", { type: "button", textContent: text, title, ariaLabel: title, onclick: on }));
    const swap = (j) => () => { [files[i], files[j]] = [files[j], files[i]]; changed(); };
    if (tool.multiple && i > 0) button("↑", S.up, swap(i - 1));
    if (tool.multiple && i < files.length - 1) button("↓", S.down, swap(i + 1));
    button("×", S.remove, () => { files.splice(i, 1); changed(); });
    return li;
  }));
  $("tool-current").hidden = !(fromEditor && files.length);
}

async function changed() {
  const mine = ++run;
  listFiles();
  $("tool-result").replaceChildren();
  status("");
  if (tool.dynamic) {
    try { await buildFields(); } catch (e) { if (mine === run) status(explain(e)); }
  }
  preview();
}

const countPages = (bytes) => withPdf(bytes, (pdf) => pdf.numPages).catch(() => 0); // 0: locked or damaged, checked on the result
// For files that could only be counted once opened or rebuilt: says so instead of handing them over.
async function within(bytes, result) {
  if ((await countPages(bytes)) <= S.maxPages) return result();
  showLimit();
  return {};
}

async function addFiles(list) {
  const images = tool.accept && tool.accept !== PDF;
  const good = [...list].filter((f) => (images ? f.type.startsWith("image/") || /\.(jpe?g|png|webp|heic)$/i.test(f.name) : f.type === "application/pdf" || /\.pdf$/i.test(f.name)));
  if (!good.length) return;
  const mine = run;
  const read = await Promise.all(good.map(async (f) => (images ? { name: f.name, blob: f } : { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
  // Keep what fits: so many files and so many pages in all. A picture is one page.
  const kept = tool.multiple && !fromEditor ? [...files] : [];
  const most = Math.min(tool.multiple ? tool.max ?? S.maxFiles : 1, S.maxFiles);
  let added = 0, refused = false;
  for (const file of read) {
    if (kept.length >= most) {
      refused ||= tool.multiple && !tool.max;
      break;
    }
    file.pages = file.bytes ? await countPages(file.bytes) : 1;
    if (kept.reduce((n, f) => n + f.pages, file.pages) > S.maxPages) { refused = true; continue; }
    kept.push(file);
    added++;
  }
  if (mine !== run) return;
  if (added) {
    files = kept;
    fromEditor = false;
    changed();
  }
  if (refused) showLimit();
}

let previewTimer;
function preview() {
  clearTimeout(previewTimer);
  const box = $("tool-preview");
  if (!tool.preview || !files.length) return box.replaceChildren();
  const mine = run;
  previewTimer = setTimeout(async () => {
    const v = values();
    if (tool.ready && !tool.ready(v)) return box.replaceChildren();
    try {
      const bytes = await tool.preview(v, files[0].bytes);
      await withPdf(bytes, async (pdf) => {
        const page = await pdf.getPage(Math.min(tool.previewPage?.(v) ?? 1, pdf.numPages));
        const view = page.getViewport({ scale: 1 });
        const { canvas } = await renderPage(page, (260 / Math.max(view.width, view.height)) * 2);
        canvas.ariaLabel = S.preview;
        if (mine === run) box.replaceChildren(canvas);
      });
    } catch (e) {
      if (mine === run) { box.replaceChildren(); status(explain(e)); }
    }
  }, 250);
}

function explain(e) {
  if (e.message === "nofields") return S.no_fields;
  if (e.message === "ranges") return fill(S.bad_ranges, e.pages ?? "?");
  if (e.message === "margins") return S.bad_margins;
  if (e.message === "characters") return S.bad_chars;
  if (e.message === "image") return S.bad_image;
  if (/encrypt|password/i.test(e.message) || e.name === "PasswordException") return S.needs_unlock;
  console.error(e);
  return S.failed;
}

function show(result) {
  const box = $("tool-result");
  box.replaceChildren();
  status(result.message ?? "");
  const button = (label, on) => el("button", "b primary", { type: "button", textContent: label, onclick: on });
  const download = (f) => saveFile(f.name, f.bytes, f.type);
  if (result.file) {
    download(result.file);
    status([fill(S.done, result.file.name, size(result.file.bytes.length)), result.message].filter(Boolean).join(" "));
    box.append(button(S.again, () => download(result.file)));
  }
  if (result.text !== undefined) {
    const area = el("textarea", "output", { value: result.text, readOnly: true, rows: 12 });
    const row = el("div", "row");
    row.append(
      el("button", "b", { type: "button", textContent: S.copy, onclick: () => navigator.clipboard.writeText(result.text).then(() => status(S.copied), () => area.select()) }),
      button(result.name, () => saveFile(result.name, new TextEncoder().encode(result.text), result.type)),
    );
    box.append(area, row);
  }
  if (result.nodes) box.append(...result.nodes);
  if (result.offer) box.append(button(result.offer.label, () => download(result.offer.file)));
}

async function go() {
  if (!files.length) return status(tool.min === 2 ? S.need_two : S.need_file);
  if (tool.min && files.length < tool.min) return status(tool.max === 2 ? S.need_two : S.need_more);
  const v = values();
  if (tool.ready && !tool.ready(v)) return;
  const mine = run, button = $("tool-run");
  button.disabled = true;
  $("tool-result").replaceChildren();
  status(S.working);
  try {
    const result = await tool.run(v, specs);
    if (mine === run) show(result);
  } catch (e) {
    if (mine === run) status(explain(e));
  } finally {
    button.disabled = false;
  }
}

export async function openTool(id) {
  if (IN_EDITOR[id]) return editor.enter(IN_EDITOR[id]);
  if (!TOOLS[id]) return;
  run++;
  forget();
  tool = { ...TOOLS[id], dynamic: id === "forms" };
  files = [];
  fromEditor = false;
  const card = document.querySelector(`[data-open="${id}"]`);
  $("tool-title").textContent = card.querySelector("b").textContent;
  $("tool-desc").textContent = card.querySelector("span").textContent;
  $("tool-note").textContent = tool.note ? S[tool.note] : "";
  $("tool-note").hidden = !tool.note;
  $("tool-choose").textContent = tool.camera ? S.take : tool.multiple ? S.choose_many : S.choose;
  $("tool-run").disabled = false;
  for (const part of ["tool-result", "tool-preview", "tool-files"]) $(part).replaceChildren();
  $("tool-current").hidden = true;
  status("");
  $("tool").showModal();
  if (!tool.dynamic) await buildFields().catch((e) => status(explain(e)));
  // The document being edited is the natural input of the tools that take one PDF.
  if (!tool.multiple && !tool.accept && id !== "unlock") {
    const mine = run;
    const current = await editor.current().catch(() => null);
    if (current && mine === run && !files.length) {
      files = [current];
      fromEditor = true;
      changed();
    }
  }
}

export function initTools(host, strings) {
  editor = host;
  S = strings;
  const input = $("tool-file");
  $("tool-choose").addEventListener("click", () => {
    input.value = "";
    input.accept = tool.accept ?? PDF;
    input.multiple = !!tool.multiple;
    if (tool.camera) input.setAttribute("capture", "environment");
    else input.removeAttribute("capture");
    input.click();
  });
  input.addEventListener("change", () => addFiles(input.files));
  $("tool-fields").addEventListener("input", () => { shown(); status(""); $("tool-result").replaceChildren(); preview(); });
  $("tool").querySelector("form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (e.submitter?.value === "close") $("tool").close();
    else go();
  });
  // "close" arrives a frame late, when another tool may already be open.
  $("tool").addEventListener("close", () => { if (!$("tool").open) { run++; files = []; forget(); $("tool-result").replaceChildren(); } });
  for (const card of document.querySelectorAll("[data-open]")) card.addEventListener("click", () => openTool(card.dataset.open));
  return { drop: addFiles };
}
