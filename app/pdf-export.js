// Builds the PDF that gets downloaded. No DOM here, so it can be tested in Node with the same code the browser runs.
//
// Marks are kept in PDF user space (what pdf.js `convertToPdfPoint` returns), so zoom, page rotation and a CropBox that
// does not start at 0,0 need no extra maths. `angle` is the rotation the page was shown with when the mark was made:
// text and images are drawn turned by it, so they read upright the way they were placed.

const BASIS = {
  0: { right: [1, 0], down: [0, -1] },
  90: { right: [0, 1], down: [1, 0] },
  180: { right: [-1, 0], down: [0, 1] },
  270: { right: [0, -1], down: [-1, 0] },
};

export const norm = (deg) => ((deg % 360) + 360) % 360;

export function offset(at, angle, right, down) {
  const b = BASIS[norm(angle)];
  return [at[0] + b.right[0] * right + b.down[0] * down, at[1] + b.right[1] * right + b.down[1] * down];
}

export const TEXT_BASELINE = 0.9; // first baseline below the top of the text box, in font sizes
export const TEXT_LEADING = 1.25;

const hex = (PDFLib, c) => PDFLib.rgb(parseInt(c.slice(1, 3), 16) / 255, parseInt(c.slice(3, 5), 16) / 255, parseInt(c.slice(5, 7), 16) / 255);

/**
 * pages: [{ src, index, rot, items }] in the wanted order; sources: Map(src -> { bytes, count }).
 * rasterText(item) -> { png, width, height } in points, for characters the built-in PDF font cannot write.
 */
export async function buildPdf(PDFLib, { pages, sources, rasterText }) {
  const load = (bytes) => PDFLib.PDFDocument.load(bytes, { updateMetadata: false });
  const first = pages[0].src;
  // Same single file, same pages, same order: edit it in place so bookmarks, links and form fields survive.
  const untouched = pages.length === sources.get(first).count && pages.every((p, i) => p.src === first && p.index === i);

  let out, targets;
  if (untouched) {
    out = await load(sources.get(first).bytes);
    targets = out.getPages();
  } else {
    out = await PDFLib.PDFDocument.create();
    const loaded = new Map();
    targets = [];
    for (const p of pages) {
      if (!loaded.has(p.src)) {
        const doc = await load(sources.get(p.src).bytes);
        // Copied pages lose their form, so write the filled values into the page first.
        try {
          if (doc.catalog.get(PDFLib.PDFName.of("AcroForm")) && doc.getForm().getFields().length) doc.getForm().flatten();
        } catch (e) { /* an unusual form stays as it is */ }
        loaded.set(p.src, doc);
      }
      const [copy] = await out.copyPages(loaded.get(p.src), [p.index]);
      targets.push(out.addPage(copy));
    }
  }

  const images = new Map();
  const embed = async (png) => {
    if (!images.has(png)) images.set(png, await (png.startsWith("data:image/jpeg") ? out.embedJpg(png) : out.embedPng(png)));
    return images.get(png);
  };
  let font = null, charset = null;

  for (let i = 0; i < pages.length; i++) {
    const page = targets[i];
    const { rot, items } = pages[i];
    if (rot) page.setRotation(PDFLib.degrees(norm(page.getRotation().angle + rot)));

    for (const it of items) {
      if (it.type === "hl") {
        page.drawRectangle({
          x: Math.min(it.a[0], it.b[0]), y: Math.min(it.a[1], it.b[1]),
          width: Math.abs(it.a[0] - it.b[0]), height: Math.abs(it.a[1] - it.b[1]),
          color: hex(PDFLib, it.color), opacity: 0.45, blendMode: PDFLib.BlendMode.Multiply,
        });
      } else if (it.type === "box") {
        page.drawRectangle({
          x: Math.min(it.a[0], it.b[0]), y: Math.min(it.a[1], it.b[1]),
          width: Math.abs(it.a[0] - it.b[0]), height: Math.abs(it.a[1] - it.b[1]),
          borderColor: hex(PDFLib, it.color), borderWidth: it.width,
        });
      } else if (it.type === "ink") {
        const [head, ...rest] = it.points;
        page.pushOperators(
          PDFLib.pushGraphicsState(), PDFLib.setStrokingColor(hex(PDFLib, it.color)), PDFLib.setLineWidth(it.width),
          PDFLib.setLineCap(PDFLib.LineCapStyle.Round), PDFLib.setLineJoin(PDFLib.LineJoinStyle.Round),
          PDFLib.moveTo(head[0], head[1]), ...(rest.length ? rest : [head]).map((p) => PDFLib.lineTo(p[0], p[1])),
          PDFLib.stroke(), PDFLib.popGraphicsState(),
        );
      } else if (it.type === "img") {
        const [x, y] = offset(it.at, it.angle, 0, it.h);
        page.drawImage(await embed(it.png), { x, y, width: it.w, height: it.h, rotate: PDFLib.degrees(it.angle) });
      } else if (it.type === "text") {
        font ||= await out.embedFont(PDFLib.StandardFonts.Helvetica);
        const lines = it.text.split("\n");
        // The library writes "?" for characters this font lacks, so check them beforehand.
        charset ||= new Set(font.getCharacterSet());
        if (lines.every((l) => [...l].every((c) => charset.has(c.codePointAt(0))))) {
          lines.forEach((line, n) => {
            const [x, y] = offset(it.at, it.angle, 0, it.size * (TEXT_BASELINE + n * TEXT_LEADING));
            page.drawText(line, { x, y, size: it.size, font, color: hex(PDFLib, it.color), rotate: PDFLib.degrees(it.angle) });
          });
        } else {
          const r = rasterText(it);
          const [x, y] = offset(it.at, it.angle, 0, r.height);
          page.drawImage(await embed(r.png), { x, y, width: r.width, height: r.height, rotate: PDFLib.degrees(it.angle) });
        }
      }
    }
  }
  return out.save();
}
