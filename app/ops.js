// The PDF operations behind the tools. No DOM here, so Node can test the same code the browser runs.
import { offset, norm } from "./pdf-export.js";

const open = (PDFLib, bytes, password) =>
  PDFLib.PDFDocument.load(bytes, { updateMetadata: false, ...(password === undefined ? {} : { password }) });

// Copied pages lose their form, so write the filled values into the page first.
function flatten(PDFLib, doc) {
  try {
    if (doc.catalog.get(PDFLib.PDFName.of("AcroForm")) && doc.getForm().getFields().length) doc.getForm().flatten();
  } catch (e) { /* an unusual form stays as it is */ }
}

/** "1-3, 5, 8-" -> [[0,1,2], [4], [7,...]]. Throws "ranges" when it makes no sense for `count` pages. */
export function parseRanges(text, count) {
  const groups = String(text).split(/[,;]/).map((s) => s.trim()).filter(Boolean).map((part) => {
    const m = /^(\d+)?\s*(-)?\s*(\d+)?$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new Error("ranges");
    const a = m[1] ? Number(m[1]) : 1;
    const b = m[3] ? Number(m[3]) : m[2] ? count : a;
    if (a < 1 || b > count || a > b) throw new Error("ranges");
    return Array.from({ length: b - a + 1 }, (_, i) => a - 1 + i);
  });
  if (!groups.length) throw new Error("ranges");
  return groups;
}

export const chunks = (count, size) =>
  Array.from({ length: Math.ceil(count / size) }, (_, n) => Array.from({ length: Math.min(size, count - n * size) }, (_, i) => n * size + i));

/** One new PDF per group of page indices. */
export async function split(PDFLib, bytes, groups) {
  const source = await open(PDFLib, bytes);
  flatten(PDFLib, source);
  const out = [];
  for (const indices of groups) {
    const doc = await PDFLib.PDFDocument.create();
    for (const page of await doc.copyPages(source, indices)) doc.addPage(page);
    out.push(await doc.save());
  }
  return out;
}

export async function merge(PDFLib, list) {
  const out = await PDFLib.PDFDocument.create();
  for (const bytes of list) {
    const source = await open(PDFLib, bytes);
    flatten(PDFLib, source);
    for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
  }
  return out.save();
}

export async function rotateAll(PDFLib, bytes, degrees) {
  const doc = await open(PDFLib, bytes);
  for (const page of doc.getPages()) page.setRotation(PDFLib.degrees(norm(page.getRotation().angle + degrees)));
  return doc.save();
}

/** The page as a person sees it: top-left corner in PDF space, turn, and visible width and height. */
export function visual(page) {
  const { x, y, width: w, height: h } = page.getCropBox();
  const angle = norm(page.getRotation().angle);
  const origin = { 0: [x, y + h], 90: [x, y], 180: [x + w, y], 270: [x + w, y + h] }[angle] ?? [x, y + h];
  return { origin, angle, width: angle % 180 ? h : w, height: angle % 180 ? w : h };
}

const hex = (PDFLib, c) => PDFLib.rgb(parseInt(c.slice(1, 3), 16) / 255, parseInt(c.slice(3, 5), 16) / 255, parseInt(c.slice(5, 7), 16) / 255);
const writable = (font, text) => {
  const set = new Set(font.getCharacterSet());
  return [...text].every((c) => set.has(c.codePointAt(0)));
};

// Draws something w by h, centred on (cx, cy) as seen on the page and tilted `tilt` degrees anticlockwise.
// `draw` receives the PDF point of its bottom-left corner (or of the baseline start, with `rise` above it) and the turn.
function placeCentred(view, cx, cy, w, rise, tilt, draw) {
  const rad = (tilt * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
  const right = cx - (w / 2) * cos + rise * sin;
  const down = cy + (w / 2) * sin + rise * cos;
  const [x, y] = offset(view.origin, view.angle, right, down);
  draw(x, y, norm(view.angle + tilt));
}

/**
 * options: { text, image (PNG bytes), size (% of page width), color, opacity, style: "diagonal"|"straight"|"mosaic",
 * position: "top"|"middle"|"bottom" }. textImage(text, color) -> PNG data URL, for letters the built-in font lacks.
 */
export async function watermark(PDFLib, bytes, options, textImage) {
  const doc = await open(PDFLib, bytes);
  const font = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
  let picture = null;
  if (options.image) picture = await doc.embedPng(options.image);
  else if (!writable(font, options.text)) picture = await doc.embedPng(await textImage(options.text, options.color));

  for (const page of doc.getPages()) {
    const view = visual(page);
    const tilt = options.style === "straight" ? 0 : options.style === "mosaic" ? 30 : 45;
    const share = (options.style === "mosaic" ? Math.min(options.size, 30) : options.size) / 100;
    const w = view.width * share;
    const size = picture ? 0 : w / font.widthOfTextAtSize(options.text, 1);
    const h = picture ? (w * picture.height) / picture.width : size;
    const draw = (cx, cy) =>
      placeCentred(view, cx, cy, w, picture ? h / 2 : size * 0.35, tilt, (x, y, turn) => {
        const common = { x, y, opacity: options.opacity, rotate: PDFLib.degrees(turn) };
        if (picture) page.drawImage(picture, { ...common, width: w, height: h });
        else page.drawText(options.text, { ...common, size, font, color: hex(PDFLib, options.color) });
      });
    if (options.style === "mosaic") {
      for (let row = 0.125; row < 1; row += 0.25) for (const col of [0.25, 0.75]) draw(view.width * col, view.height * row);
    } else {
      const tall = Math.abs(w * Math.sin((tilt * Math.PI) / 180)) + h;
      const cy = options.position === "top" ? tall / 2 + 24 : options.position === "bottom" ? view.height - tall / 2 - 24 : view.height / 2;
      draw(view.width / 2, cy);
    }
  }
  return doc.save();
}

/** options: { position: "bottom-center" etc., format: "{n}" / "{n} / {total}" / "Page {n} of {total}", start, from, size } */
export async function pageNumbers(PDFLib, bytes, { position, format, start = 1, from = 1, size = 11 }, textImage) {
  const doc = await open(PDFLib, bytes);
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  const pages = doc.getPages().slice(Math.max(from - 1, 0));
  const [vertical, horizontal] = position.split("-");
  const margin = 28;
  for (const [i, page] of pages.entries()) {
    const view = visual(page);
    const text = format.replaceAll("{n}", String(start + i)).replaceAll("{total}", String(start + pages.length - 1));
    const picture = writable(font, text) ? null : await doc.embedPng(await textImage(text, "#000000", "normal"));
    // textImage draws 200px letters on a 260px tall line, with the baseline about 70px above the bottom.
    const w = picture ? (picture.width * size) / 200 : font.widthOfTextAtSize(text, size);
    const right = horizontal === "left" ? margin : horizontal === "right" ? view.width - margin - w : (view.width - w) / 2;
    const down = vertical === "top" ? margin : view.height - margin + size * 0.7;
    const [x, y] = offset(view.origin, view.angle, right, picture ? down + size * 0.3 : down);
    const rotate = PDFLib.degrees(view.angle);
    if (picture) page.drawImage(picture, { x, y, width: w, height: size * 1.3, rotate });
    else page.drawText(text, { x, y, size, font, rotate });
  }
  return doc.save();
}

/** Margins in points, as seen on screen. The hidden part stays inside the file: this is framing, not redaction. */
export async function crop(PDFLib, bytes, margins, indices) {
  const doc = await open(PDFLib, bytes);
  const pages = doc.getPages();
  for (const i of indices ?? pages.map((_, n) => n)) {
    const view = visual(pages[i]);
    const width = view.width - margins.left - margins.right, height = view.height - margins.top - margins.bottom;
    if (width < 20 || height < 20) throw new Error("margins");
    const a = offset(view.origin, view.angle, margins.left, margins.top);
    const b = offset(view.origin, view.angle, margins.left + width, margins.top + height);
    const box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])];
    pages[i].setCropBox(...box);
  }
  return doc.save();
}

export async function protect(PDFLib, bytes, password) {
  const doc = await open(PDFLib, bytes);
  // The library picks the cipher from the file's version; old files would get 40-bit RC4. 1.7 gives AES-256.
  doc.context.header = PDFLib.PDFHeader.forVersion(1, 7);
  const owner = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(36)).join("");
  await doc.encrypt({
    userPassword: password, ownerPassword: owner,
    permissions: { printing: "highResolution", modifying: true, copying: true, annotating: true, fillingForms: true, contentAccessibility: true, documentAssembly: true },
  });
  return doc.save();
}

/** Needs the password: this removes it, it does not guess it. */
export async function unlock(PDFLib, bytes, password) {
  const source = await open(PDFLib, bytes, password);
  flatten(PDFLib, source);
  const out = await PDFLib.PDFDocument.create();
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
  return out.save();
}

export async function repair(PDFLib, bytes) {
  const source = await PDFLib.PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
  const out = await PDFLib.PDFDocument.create();
  for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
  return out.save();
}

const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };

/** images: [{ bytes, type: "jpg"|"png", width, height }] (pixels). size: "fit"|"a4"|"letter"; margin in points. */
export async function imagesToPdf(PDFLib, images, { size = "fit", margin = 0 } = {}) {
  const doc = await PDFLib.PDFDocument.create();
  for (const image of images) {
    const picture = image.type === "png" ? await doc.embedPng(image.bytes) : await doc.embedJpg(image.bytes);
    let pw, ph, w, h;
    if (size === "fit") {
      // A photo would make a huge page at one point per pixel: keep the long side to a letter page.
      const k = Math.min(1, 792 / Math.max(image.width, image.height));
      w = image.width * k; h = image.height * k; pw = w + margin * 2; ph = h + margin * 2;
    } else {
      [pw, ph] = image.width > image.height ? [...SIZES[size]].reverse() : SIZES[size];
      const k = Math.min((pw - margin * 2) / image.width, (ph - margin * 2) / image.height);
      w = image.width * k; h = image.height * k;
    }
    doc.addPage([pw, ph]).drawImage(picture, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
  }
  return doc.save();
}

/** pages: what pdf.js getTextContent() gives, one per page. */
export function toText(pages, markdown) {
  const all = pages.flatMap((c) => c.items.filter((i) => i.str.trim()).map((i) => Math.round(Math.abs(i.transform[3]) * 2) / 2));
  const counts = new Map();
  for (const s of all) counts.set(s, (counts.get(s) ?? 0) + 1);
  const body = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 12;

  return pages.map((content) => {
    const lines = [];
    let line = null;
    for (const item of content.items) {
      const size = Math.abs(item.transform[3]), x = item.transform[4], y = item.transform[5];
      if (item.str.trim()) {
        if (!line || Math.abs(y - line.y) > Math.max(size, line.size) * 0.5) lines.push((line = { y, size, text: "", end: x }));
        if (line.text && !line.text.endsWith(" ") && x - line.end > size * 0.2) line.text += " ";
        line.text += item.str;
        line.size = Math.max(line.size, size);
        line.end = x + item.width;
      } else if (line && item.str) {
        line.text += " ";
      }
      if (item.hasEOL) line = null;
    }
    let previous = null;
    return lines.map((l) => {
      let text = l.text.replace(/\s+/g, " ").trim();
      if (markdown) {
        if (l.size >= body * 1.6) text = `# ${text}`;
        else if (l.size >= body * 1.25) text = `## ${text}`;
        else text = text.replace(/^[•◦▪‣]\s*/, "- ");
      }
      // A gap wider than a normal line break starts a new paragraph.
      const gap = previous && previous.y - l.y > l.size * 1.8;
      previous = l;
      return (gap ? "\n" : "") + text;
    }).join("\n");
  }).join("\n\n").trim();
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A plain zip without compression: PDFs and JPGs are already compressed. files: [{ name, bytes }] */
export function zip(files) {
  const parts = [], central = [];
  let at = 0;
  const record = (size, fields) => {
    const view = new DataView(new ArrayBuffer(size));
    for (const [offsetAt, value, width] of fields) view[width === 4 ? "setUint32" : "setUint16"](offsetAt, value, true);
    return new Uint8Array(view.buffer);
  };
  const used = new Set();
  for (const file of files) {
    let name = file.name.replace(/[\\/]/g, "_");
    for (let n = 2; used.has(name); n++) name = file.name.replace(/(\.[^.]*)?$/, `-${n}$1`);
    used.add(name);
    const label = new TextEncoder().encode(name), crc = crc32(file.bytes), size = file.bytes.length;
    const common = [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [12, 0x21, 2], [14, crc, 4], [18, size, 4], [22, size, 4], [26, label.length, 2]];
    parts.push(record(30, common), label, file.bytes);
    central.push(record(46, [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [14, 0x21, 2], [16, crc, 4], [20, size, 4], [24, size, 4], [28, label.length, 2], [42, at, 4]]), label);
    at += 30 + label.length + size;
  }
  const length = central.reduce((n, p) => n + p.length, 0);
  const end = record(22, [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, length, 4], [16, at, 4]]);
  const out = new Uint8Array(at + length + end.length);
  let pos = 0;
  for (const p of [...parts, ...central, end]) { out.set(p, pos); pos += p.length; }
  return out;
}

/**
 * Re-encodes the JPEG pictures inside the file, which is where the weight of a scan is. Text stays text.
 * reencode(jpegBytes) -> { bytes, width, height } or null. Returns how many pictures got smaller.
 */
export async function compressImages(PDFLib, bytes, reencode) {
  const doc = await open(PDFLib, bytes);
  const { context } = doc;
  const N = (name) => PDFLib.PDFName.of(name);
  const get = (dict, name) => context.lookup(dict.get(N(name)));
  // Only colour and grey: a browser cannot be trusted to decode CMYK or indexed JPEGs the way a PDF reader does.
  const plainColour = (space) => {
    if (space === N("DeviceRGB") || space === N("DeviceGray")) return true;
    if (!(space instanceof PDFLib.PDFArray) || space.lookup(0) !== N("ICCBased")) return false;
    const channels = space.lookup(1)?.dict?.lookup(N("N"))?.asNumber();
    return channels === 1 || channels === 3;
  };
  let changed = 0;
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFLib.PDFRawStream)) continue;
    const { dict } = object;
    if (get(dict, "Subtype") !== N("Image") || dict.has(N("Decode")) || dict.has(N("ImageMask")) || dict.has(N("Mask"))) continue;
    let filter = get(dict, "Filter");
    if (filter instanceof PDFLib.PDFArray && filter.size() === 1) filter = filter.lookup(0);
    if (filter !== N("DCTDecode") || !plainColour(get(dict, "ColorSpace"))) continue;
    if (get(dict, "SMask")?.dict?.has(N("Matte"))) continue;
    const smaller = await reencode(object.contents).catch(() => null);
    if (!smaller || smaller.bytes.length >= object.contents.length) continue;
    const next = dict.clone(context);
    next.set(N("Width"), PDFLib.PDFNumber.of(smaller.width));
    next.set(N("Height"), PDFLib.PDFNumber.of(smaller.height));
    next.set(N("ColorSpace"), N("DeviceRGB"));
    next.set(N("BitsPerComponent"), PDFLib.PDFNumber.of(8));
    next.set(N("Filter"), N("DCTDecode"));
    next.set(N("Length"), PDFLib.PDFNumber.of(smaller.bytes.length));
    next.delete(N("DecodeParms"));
    context.assign(ref, PDFLib.PDFRawStream.of(next, smaller.bytes));
    changed++;
  }
  return { bytes: await doc.save(), changed };
}

/** The fields a person can fill: [{ name, kind: "text"|"check"|"choice", value, options, multiline, page }] */
export async function listFields(PDFLib, bytes) {
  const doc = await open(PDFLib, bytes);
  const pages = doc.getPages();
  const pageOf = (field) => {
    for (const widget of field.acroField.getWidgets()) {
      const ref = doc.context.getObjectRef(widget.dict);
      const n = pages.findIndex((page) => page.node.Annots()?.asArray().includes(ref));
      if (n >= 0) return n + 1;
    }
    return 0;
  };
  const out = [];
  for (const field of doc.getForm().getFields()) {
    if (field.isReadOnly()) continue;
    const base = { name: field.getName(), page: pageOf(field) };
    if (field instanceof PDFLib.PDFTextField) out.push({ ...base, kind: "text", value: field.getText() ?? "", multiline: field.isMultiline() });
    else if (field instanceof PDFLib.PDFCheckBox) out.push({ ...base, kind: "check", value: field.isChecked() });
    else if (field instanceof PDFLib.PDFRadioGroup) out.push({ ...base, kind: "choice", value: field.getSelected() ?? "", options: field.getOptions() });
    else if (field instanceof PDFLib.PDFDropdown || field instanceof PDFLib.PDFOptionList) out.push({ ...base, kind: "choice", value: field.getSelected()[0] ?? "", options: field.getOptions() });
  }
  return out.sort((a, b) => a.page - b.page);
}

/** values: { name: text | boolean }. Throws "characters" when the form's font cannot write one of them. */
export async function fillFields(PDFLib, bytes, values, { flatten: fix = false } = {}) {
  const doc = await open(PDFLib, bytes);
  const form = doc.getForm();
  const set = new Set((await doc.embedFont(PDFLib.StandardFonts.Helvetica)).getCharacterSet());
  const typed = Object.values(values).filter((v) => typeof v === "string").join("");
  if ([...typed].some((c) => !"\n\r\t".includes(c) && !set.has(c.codePointAt(0)))) throw new Error("characters");
  for (const field of form.getFields()) {
    const name = field.getName();
    if (!(name in values) || field.isReadOnly()) continue;
    const value = values[name];
    if (field instanceof PDFLib.PDFTextField) {
      const max = field.getMaxLength();
      field.setText(value ? String(value).slice(0, max ?? undefined) : undefined);
    } else if (field instanceof PDFLib.PDFCheckBox) value ? field.check() : field.uncheck();
    else if (value) field.select(value);
    else field.clear();
  }
  try {
    form.updateFieldAppearances();
    if (fix) form.flatten();
    return await doc.save();
  } catch (e) {
    throw /encode|WinAnsi/i.test(e.message) ? new Error("characters") : e;
  }
}

/** "locked": needs a password to open; "restricted": opens, but limits printing or copying; "open". */
export async function lockState(PDFLib, bytes) {
  try { await open(PDFLib, bytes); return "open"; } catch (e) { if (!/encrypt/i.test(e.message)) throw e; }
  try { await open(PDFLib, bytes, ""); return "restricted"; } catch (e) { return "locked"; }
}
