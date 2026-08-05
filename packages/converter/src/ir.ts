import type { Block } from "@aws-sdk/client-textract";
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

const childText = (block: Block, byId: ReadonlyMap<string, Block>): string => {
  if (block.Text?.trim()) return block.Text.trim();
  const childIds = block.Relationships?.find((relation) => relation.Type === "CHILD")?.Ids ?? [];
  const parts: string[] = [];
  for (const id of childIds) {
    const child = byId.get(id);
    if (!child) continue;
    if (child.BlockType === "LINE" && child.Text) {
      parts.push(child.Text.trim());
      continue;
    }
    if (child.BlockType === "WORD" && child.Text) {
      parts.push(child.Text.trim());
      continue;
    }
    const nested = childText(child, byId);
    if (nested) parts.push(nested);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
};

const sortKey = (block: Block): [number, number, number] => [
  block.Page ?? 1,
  block.Geometry?.BoundingBox?.Top ?? 0,
  block.Geometry?.BoundingBox?.Left ?? 0,
];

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
  const layoutBlocks = opts.blocks
    .filter((block) => block.BlockType?.startsWith("LAYOUT_"))
    .slice()
    .sort((a, b) => {
      const [ap, at, al] = sortKey(a);
      const [bp, bt, bl] = sortKey(b);
      return ap - bp || at - bt || al - bl;
    });

  const pageCount = opts.blocks.reduce((max, block) => Math.max(max, block.Page ?? 1), 1);
  const documentBlocks: DocumentBlock[] = [];
  let order = 0;

  if (layoutBlocks.length > 0) {
    for (const block of layoutBlocks) {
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
    const lines = opts.blocks
      .filter((block) => block.BlockType === "LINE" && block.Text)
      .slice()
      .sort((a, b) => {
        const [ap, at, al] = sortKey(a);
        const [bp, bt, bl] = sortKey(b);
        return ap - bp || at - bt || al - bl;
      });
    for (const block of lines) {
      const text = block.Text?.trim() ?? "";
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
