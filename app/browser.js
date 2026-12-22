// What needs a browser: pdf.js, canvases and downloads. Shared by the editor and the tools.
import * as pdfjs from "./vendor/pdfjs/pdf.min.mjs";

const lib = (path) => new URL(`./vendor/pdfjs/${path}`, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = lib("pdf.worker.min.mjs");

/** The web version's limit, with where to get more. */
export function showLimit() {
  const dialog = document.getElementById("limit");
  if (!dialog.open) dialog.showModal();
}

export const loadingTask = (bytes, password) =>
  pdfjs.getDocument({
    data: bytes.slice(), password, cMapUrl: lib("cmaps/"), cMapPacked: true, standardFontDataUrl: lib("standard_fonts/"),
    wasmUrl: lib("wasm/"), iccUrl: lib("iccs/"),
  });

/** Runs `use` with the opened document and always frees it afterwards. */
export async function withPdf(bytes, use) {
  const task = loadingTask(bytes);
  try { return await use(await task.promise); } finally { await task.destroy(); }
}

export const newCanvas = (width, height) => Object.assign(document.createElement("canvas"), { width: Math.max(Math.floor(width), 1), height: Math.max(Math.floor(height), 1) });
// Frees the memory at once; iPhone has little to spare.
export const drop = (canvas) => (canvas.width = canvas.height = 0);

/** Draws a page off screen. "print" keeps going when the tab is in the background. */
export async function renderPage(page, scale) {
  let viewport = page.getViewport({ scale });
  const fit = Math.sqrt(16e6 / (viewport.width * viewport.height)); // the iPhone canvas limit
  if (fit < 1) viewport = page.getViewport({ scale: scale * fit });
  const canvas = newCanvas(viewport.width, viewport.height);
  await page.render({ canvas, viewport, intent: "print" }).promise;
  return { canvas, viewport };
}

export const toBytes = (canvas, type = "image/jpeg", quality = 0.9) =>
  new Promise((ok, fail) => canvas.toBlob((blob) => (blob ? blob.arrayBuffer().then((b) => ok(new Uint8Array(b))) : fail(new Error("canvas"))), type, quality));

export function saveFile(name, bytes, type = "application/pdf") {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * The same pages as pictures: nothing under them survives. boxes(i) gives rectangles in PDF space to paint black,
 * on top of everything that was drawn, form fields and comments included.
 */
export async function rasterPdf(PDFLib, bytes, { dpi = 150, quality = 0.85, boxes, onPage } = {}) {
  const out = await PDFLib.PDFDocument.create();
  await withPdf(bytes, async (pdf) => {
    for (let i = 0; i < pdf.numPages; i++) {
      onPage?.(i + 1, pdf.numPages);
      const page = await pdf.getPage(i + 1);
      const { canvas, viewport } = await renderPage(page, dpi / 72);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#000";
      for (const [a, b] of boxes?.(i) ?? []) {
        const [x1, y1] = viewport.convertToViewportPoint(...a), [x2, y2] = viewport.convertToViewportPoint(...b);
        ctx.fillRect(Math.floor(Math.min(x1, x2)), Math.floor(Math.min(y1, y2)), Math.ceil(Math.abs(x2 - x1)) + 1, Math.ceil(Math.abs(y2 - y1)) + 1);
      }
      const picture = await out.embedJpg(await toBytes(canvas, "image/jpeg", quality));
      drop(canvas);
      const size = page.getViewport({ scale: 1 });
      out.addPage([size.width, size.height]).drawImage(picture, { x: 0, y: 0, width: size.width, height: size.height });
    }
  });
  return out.save();
}

/** Any picture the browser can read, on a canvas no larger than maxSide. */
export async function pictureCanvas(blob, maxSide, options) {
  const bitmap = await createImageBitmap(blob, options);
  const k = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = newCanvas(bitmap.width * k, bitmap.height * k);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

/** For compressImages. A PDF ignores the camera's orientation tag, so this must too. */
export const reencoder = (maxSide, quality) => async (bytes) => {
  const canvas = await pictureCanvas(new Blob([bytes], { type: "image/jpeg" }), maxSide, { imageOrientation: "none" });
  const result = { bytes: await toBytes(canvas, "image/jpeg", quality), width: canvas.width, height: canvas.height };
  drop(canvas);
  return result;
};
