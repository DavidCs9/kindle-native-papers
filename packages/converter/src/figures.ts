import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DocumentBlock, PaperDocument } from "./types.js";

export interface PageImage {
  readonly page: number;
  readonly filePath: string;
}

const area = (block: DocumentBlock): number => {
  const box = block.bbox;
  if (!box) return 0;
  return box.width * box.height;
};

const loadSharp = async () => {
  const mod = await import("sharp");
  return mod.default;
};

/** Crop layout figures when bbox is usable; otherwise attach full page images as fallbacks. */
export const enrichFigures = async (
  document: PaperDocument,
  pageImages: readonly PageImage[],
  outputDir: string,
): Promise<PaperDocument> => {
  await mkdir(outputDir, { recursive: true });
  const byPage = new Map(pageImages.map((image) => [image.page, image.filePath]));
  const blocks: DocumentBlock[] = [];
  let figureIndex = 0;
  const pagesWithCroppedFigure = new Set<number>();
  const needsSharp = pageImages.length > 0;
  const sharp = needsSharp ? await loadSharp() : null;

  for (const block of document.blocks) {
    if (block.kind !== "figure") {
      blocks.push(block);
      continue;
    }

    const pagePath = byPage.get(block.page);
    const box = block.bbox;
    const usableCrop =
      Boolean(sharp) && pagePath && box && box.width >= 0.08 && box.height >= 0.08 && area(block) >= 0.01;

    if (usableCrop && sharp && pagePath && box) {
      const meta = await sharp(pagePath).metadata();
      const width = meta.width ?? 0;
      const height = meta.height ?? 0;
      if (width > 0 && height > 0) {
        const left = Math.max(0, Math.floor(box.left * width));
        const top = Math.max(0, Math.floor(box.top * height));
        const cropWidth = Math.min(width - left, Math.ceil(box.width * width));
        const cropHeight = Math.min(height - top, Math.ceil(box.height * height));
        if (cropWidth > 20 && cropHeight > 20) {
          figureIndex += 1;
          const fileName = `fig-${figureIndex}-p${block.page}.png`;
          const outPath = path.join(outputDir, fileName);
          await sharp(pagePath)
            .extract({ left, top, width: cropWidth, height: cropHeight })
            .png()
            .toFile(outPath);
          pagesWithCroppedFigure.add(block.page);
          blocks.push({
            ...block,
            imagePath: path.posix.join("figures", fileName),
            text: block.text ?? `Figure ${figureIndex}`,
          });
          continue;
        }
      }
    }

    blocks.push(block);
  }

  const pagesNeedingFallback = new Set<number>();
  for (const block of blocks) {
    if (block.kind === "figure" && !block.imagePath) {
      pagesNeedingFallback.add(block.page);
    }
  }

  // Only fall back to full-page scans when a page has essentially no recoverable text.
  // Dumping every page image into a reflowable EPUB destroys Kindle readability.
  const textCharsByPage = new Map<number, number>();
  for (const block of blocks) {
    if (!block.text) continue;
    if (block.kind === "header" || block.kind === "footer") continue;
    textCharsByPage.set(block.page, (textCharsByPage.get(block.page) ?? 0) + block.text.length);
  }
  if (!blocks.some((block) => block.kind === "figure" && block.imagePath) && pageImages.length > 0) {
    for (const image of pageImages) {
      if ((textCharsByPage.get(image.page) ?? 0) < 80) {
        pagesNeedingFallback.add(image.page);
      }
    }
  }

  const withFallbacks: DocumentBlock[] = [...blocks];
  let orderBase = withFallbacks.reduce((max, block) => Math.max(max, block.order), 0) + 1;

  for (const page of [...pagesNeedingFallback].sort((a, b) => a - b)) {
    if (pagesWithCroppedFigure.has(page)) continue;
    const pagePath = byPage.get(page);
    if (!pagePath || !sharp) continue;
    const fileName = `page-${page}.png`;
    const outPath = path.join(outputDir, fileName);
    await sharp(await readFile(pagePath))
      .resize({ width: 1200, withoutEnlargement: true })
      .png()
      .toFile(outPath);

    const lastOnPage = [...withFallbacks].map((b, i) => ({ b, i })).filter(({ b }) => b.page === page).pop();
    const insertAt = lastOnPage ? lastOnPage.i + 1 : withFallbacks.length;

    withFallbacks.splice(insertAt, 0, {
      id: `page-image-${page}`,
      kind: "page_image",
      page,
      order: orderBase++,
      imagePath: path.posix.join("figures", fileName),
      text: `Page ${page} (scan)`,
    });
  }

  const cleaned = withFallbacks.filter((block) => block.kind !== "figure" || Boolean(block.imagePath));

  return { ...document, blocks: cleaned };
};

export const writeJson = async (filePath: string, value: unknown): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};
