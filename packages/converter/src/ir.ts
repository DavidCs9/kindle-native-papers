import type { Block } from "@aws-sdk/client-textract";
import { dehyphenateText } from "./cleanup.js";
import type { BlockKind, BoundingBox, DocumentBlock, PaperDocument } from "./types.js";

const layoutKind = (blockType: string | undefined): BlockKind | null => {
  switch (blockType) {
    case "LAYOUT_TITLE":
      return "title";
    case "LAYOUT_SECTION_HEADER":
      return "heading";
    case "LAYOUT_TEXT":
      return "paragraph";
    case "LAYOUT_LIST":
      return "list_item";
    case "LAYOUT_FIGURE":
      return "figure";
    case "LAYOUT_HEADER":
      return "header";
    case "LAYOUT_FOOTER":
      return "footer";
    case "LAYOUT_TABLE":
      return "other";
    case "LAYOUT_KEY_VALUE":
      return "other";
    default:
      return null;
  }
};

const bboxFromBlock = (block: Block): BoundingBox | undefined => {
  const box = block.Geometry?.BoundingBox;
  if (!box) return undefined;
  return {
    left: box.Left ?? 0,
    top: box.Top ?? 0,
    width: box.Width ?? 0,
    height: box.Height ?? 0,
  };
};

const topOf = (block: Block): number => block.Geometry?.BoundingBox?.Top ?? 0;
const leftOf = (block: Block): number => block.Geometry?.BoundingBox?.Left ?? 0;
const widthOf = (block: Block): number => block.Geometry?.BoundingBox?.Width ?? 0;

const centerX = (block: Block): number => leftOf(block) + widthOf(block) / 2;

/**
 * Detect a vertical gutter between columns from block center-x histogram.
 * Returns the split x in [0,1], or null for single-column pages.
 */
export const detectColumnSplit = (blocks: readonly Block[]): number | null => {
  const centers = blocks
    .map(centerX)
    .filter((x) => x > 0.05 && x < 0.95)
    .sort((a, b) => a - b);
  if (centers.length < 4) return null;

  let bestGap = 0;
  let bestMid = 0.5;
  for (let i = 0; i < centers.length - 1; i += 1) {
    const gap = centers[i + 1]! - centers[i]!;
    const mid = (centers[i + 1]! + centers[i]!) / 2;
    if (mid < 0.28 || mid > 0.72) continue;
    if (gap > bestGap) {
      bestGap = gap;
      bestMid = mid;
    }
  }
  if (bestGap < 0.08) return null;

  const leftCount = centers.filter((x) => x < bestMid).length;
  const rightCount = centers.length - leftCount;
  if (leftCount < 2 || rightCount < 2) return null;
  return bestMid;
};

/** Full-width or truly gutter-crossing / centered band blocks (title, authors). */
export const isSpanningBlock = (block: Block, split: number): boolean => {
  const box = block.Geometry?.BoundingBox;
  if (!box) return false;
  const left = box.Left ?? 0;
  const width = box.Width ?? 0;
  const right = left + width;
  const cx = left + width / 2;
  if (width >= 0.45) return true;
  // Centered bands (author lines, subtitles) — not regular column text
  if (width >= 0.2 && Math.abs(cx - 0.5) <= 0.1) return true;
  // Must deeply cross the gutter into both columns (avoid left-col blocks that only touch)
  const crossesDeeply = left < split - 0.05 && right > split + 0.05;
  if (!crossesDeeply) return false;
  return split - left >= 0.15 && right - split >= 0.15;
};

const byTopLeft = (a: Block, b: Block): number => topOf(a) - topOf(b) || leftOf(a) - leftOf(b);

/**
 * Reading order for a single page:
 * 1) Header spanning bands above column body (title/authors)
 * 2) Left column top→bottom
 * 3) Right column top→bottom
 * 4) Mid/late spanning blocks (figures) after column text
 */
export const sortPageReadingOrder = (blocks: readonly Block[], split: number | null): Block[] => {
  const content = blocks.filter(
    (b) =>
      b.BlockType !== "LAYOUT_HEADER" &&
      b.BlockType !== "LAYOUT_FOOTER" &&
      b.BlockType !== "LAYOUT_PAGE_NUMBER",
  );
  if (content.length <= 1) return [...content];
  if (split == null) return content.slice().sort(byTopLeft);

  const spans = content.filter((b) => isSpanningBlock(b, split));
  const columnar = content.filter((b) => !isSpanningBlock(b, split));
  const firstColTop = columnar.length > 0 ? Math.min(...columnar.map(topOf)) : 1;

  // Figures always trail page text; only title/author bands stay in the header.
  const headerSpans = spans
    .filter((b) => b.BlockType !== "LAYOUT_FIGURE" && topOf(b) < firstColTop - 0.008)
    .sort(byTopLeft);
  const bodySpans = spans
    .filter((b) => b.BlockType === "LAYOUT_FIGURE" || topOf(b) >= firstColTop - 0.008)
    .sort(byTopLeft);

  const left = columnar.filter((b) => centerX(b) < split).sort(byTopLeft);
  const right = columnar.filter((b) => centerX(b) >= split).sort(byTopLeft);

  // Place mid-page figures/tables after both columns so they don't interrupt column text.
  return [...headerSpans, ...left, ...right, ...bodySpans];
};

/** Multi-page stable sort using per-page reading order. */
export const sortBlocksReadingOrder = (
  blocks: readonly Block[],
  splitByPage: ReadonlyMap<number, number | null>,
): Block[] => {
  const byPage = new Map<number, Block[]>();
  for (const block of blocks) {
    const page = block.Page ?? 1;
    const list = byPage.get(page) ?? [];
    list.push(block);
    byPage.set(page, list);
  }
  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const out: Block[] = [];
  for (const page of pages) {
    out.push(...sortPageReadingOrder(byPage.get(page) ?? [], splitByPage.get(page) ?? null));
  }
  return out;
};

/** @deprecated kept for tests — prefer sortPageReadingOrder */
export const compareReadingOrder = (
  a: Block,
  b: Block,
  splitByPage: ReadonlyMap<number, number | null>,
): number => {
  const sorted = sortBlocksReadingOrder([a, b], splitByPage);
  return sorted[0] === a ? -1 : 1;
};

const childText = (block: Block, byId: ReadonlyMap<string, Block>): string => {
  if (block.Text?.trim()) return dehyphenateText(block.Text.trim());
  const childIds = block.Relationships?.find((relation) => relation.Type === "CHILD")?.Ids ?? [];
  const parts: string[] = [];
  for (const id of childIds) {
    const child = byId.get(id);
    if (!child) continue;
    let piece = "";
    if (child.BlockType === "LINE" && child.Text) {
      piece = child.Text.trim();
    } else if (child.BlockType === "WORD" && child.Text) {
      piece = child.Text.trim();
    } else {
      piece = childText(child, byId);
    }
    if (!piece) continue;
    const prev = parts[parts.length - 1];
    if (prev && /[A-Za-z]-$/.test(prev) && /^[a-z]/.test(piece)) {
      parts[parts.length - 1] = `${prev.slice(0, -1)}${piece}`;
    } else {
      parts.push(piece);
    }
  }
  return dehyphenateText(parts.join(" ").replace(/\s+/g, " ").trim());
};

const guessHeadingLevel = (text: string, kind: BlockKind): number | undefined => {
  if (kind === "title") return 1;
  if (kind !== "heading") return undefined;
  if (/^\d+(\.\d+){2,}/.test(text)) return 3;
  if (/^\d+\.\d+/.test(text)) return 2;
  if (/^\d+\.?\s/.test(text) || /^[IVXLC]+\./.test(text)) return 2;
  if (text.length <= 60 && text === text.toUpperCase()) return 2;
  return 2;
};

/**
 * Prefer LAYOUT_* blocks when present. Fall back to LINE blocks sorted by reading order.
 */
export const textractBlocksToDocument = (opts: {
  readonly blocks: readonly Block[];
  readonly sourceFileName: string;
  readonly titleHint?: string;
}): PaperDocument => {
  const byId = new Map(opts.blocks.map((block) => [block.Id ?? "", block]));
  const layoutBlocks = opts.blocks.filter((block) => block.BlockType?.startsWith("LAYOUT_"));

  const pageCount = opts.blocks.reduce((max, block) => Math.max(max, block.Page ?? 1), 1);
  const documentBlocks: DocumentBlock[] = [];
  let order = 0;

  if (layoutBlocks.length > 0) {
    const byPage = new Map<number, Block[]>();
    for (const block of layoutBlocks) {
      const page = block.Page ?? 1;
      const list = byPage.get(page) ?? [];
      list.push(block);
      byPage.set(page, list);
    }
    const splitByPage = new Map<number, number | null>();
    for (const [page, pageBlocks] of byPage) {
      const textish = pageBlocks.filter((b) => {
        const kind = layoutKind(b.BlockType);
        return kind === "paragraph" || kind === "heading" || kind === "title" || kind === "list_item";
      });
      // Exclude wide spanning candidates from split detection so title/authors don't distort the gutter gap
      const forSplit = (textish.length >= 4 ? textish : pageBlocks).filter((b) => widthOf(b) < 0.42);
      splitByPage.set(page, detectColumnSplit(forSplit.length >= 4 ? forSplit : textish));
    }

    const sorted = sortBlocksReadingOrder(layoutBlocks, splitByPage);

    for (const block of sorted) {
      const kind = layoutKind(block.BlockType);
      if (!kind) continue;
      if (kind === "header" || kind === "footer") continue;
      const text = kind === "figure" ? undefined : childText(block, byId);
      if (kind !== "figure" && !text) continue;
      const id = block.Id ?? `b-${order}`;
      documentBlocks.push({
        id,
        kind,
        text,
        page: block.Page ?? 1,
        order: order++,
        bbox: bboxFromBlock(block),
        confidence: block.Confidence,
        level: text ? guessHeadingLevel(text, kind) : undefined,
      });
    }
  } else {
    const lines = opts.blocks.filter((block) => block.BlockType === "LINE" && block.Text);
    const byPage = new Map<number, Block[]>();
    for (const block of lines) {
      const page = block.Page ?? 1;
      const list = byPage.get(page) ?? [];
      list.push(block);
      byPage.set(page, list);
    }
    const splitByPage = new Map<number, number | null>();
    for (const [page, pageBlocks] of byPage) {
      const forSplit = pageBlocks.filter((b) => widthOf(b) < 0.42);
      splitByPage.set(page, detectColumnSplit(forSplit.length >= 4 ? forSplit : pageBlocks));
    }
    const sorted = sortBlocksReadingOrder(lines, splitByPage);
    for (const block of sorted) {
      const text = dehyphenateText(block.Text?.trim() ?? "");
      if (!text) continue;
      const looksHeading =
        text.length <= 80 &&
        (text === text.toUpperCase() || /^\d+(\.\d+)*\s+\S/.test(text) || /^[IVXLC]+\./.test(text));
      documentBlocks.push({
        id: block.Id ?? `line-${order}`,
        kind: looksHeading ? "heading" : "paragraph",
        text,
        page: block.Page ?? 1,
        order: order++,
        bbox: bboxFromBlock(block),
        confidence: block.Confidence,
        level: looksHeading ? guessHeadingLevel(text, "heading") : undefined,
      });
    }
  }

  const titleFromBlocks =
    documentBlocks.find((b) => b.kind === "title")?.text ??
    documentBlocks.find((b) => b.kind === "heading")?.text ??
    opts.titleHint ??
    opts.sourceFileName.replace(/\.pdf$/i, "");

  return {
    meta: {
      title: titleFromBlocks,
      sourceFileName: opts.sourceFileName,
      pageCount,
      createdAt: new Date().toISOString(),
      engine: "textract",
    },
    blocks: documentBlocks,
  };
};
