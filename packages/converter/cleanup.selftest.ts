import assert from "node:assert/strict";
import {
  cleanupDocument,
  dehyphenateText,
  isNoiseBlock,
  joinBrokenParagraphs,
  repairScientificOcr,
} from "./src/cleanup.js";
import { detectColumnSplit } from "./src/ir.js";
import type { DocumentBlock, PaperDocument } from "./src/types.js";
import type { Block } from "@aws-sdk/client-textract";

const block = (partial: Partial<DocumentBlock> & Pick<DocumentBlock, "id" | "kind" | "page" | "order">): DocumentBlock => ({
  ...partial,
});

// --- dehyphenate ---
assert.equal(dehyphenateText("program- ming"), "programming");
assert.equal(dehyphenateText("modifi- cations of programs"), "modifications of programs");
assert.equal(dehyphenateText("state-of-the-art"), "state-of-the-art"); // keep compound hyphens
assert.equal(dehyphenateText("XP's metaphor"), "XP's metaphor");

// --- scientific OCR ---
assert.equal(repairScientificOcr("(word, document ID> pairs"), "(word, document ID) pairs");
assert.equal(
  repairScientificOcr('(word, list (document ID)> pair'),
  "(word, list (document ID)) pair",
);
assert.equal(repairScientificOcr('e.g. "hash mod R"'), 'e.g. "hash(key) mod R"');
assert.equal(
  repairScientificOcr('using mod R" as the partitioning'),
  'using "hash(Hostname(urlkey)) mod R" as the partitioning',
);

// --- noise ---
assert.equal(isNoiseBlock(block({ id: "1", kind: "paragraph", page: 1, order: 0, text: "e" })), true);
assert.equal(isNoiseBlock(block({ id: "2", kind: "paragraph", page: 1, order: 0, text: "hak-" })), true);
assert.equal(
  isNoiseBlock(
    block({
      id: "3",
      kind: "paragraph",
      page: 1,
      order: 0,
      text: "S e 3 1 1 S ) 3 a d e e e e 1, D",
    }),
  ),
  true,
);
assert.equal(
  isNoiseBlock(
    block({
      id: "4",
      kind: "paragraph",
      page: 1,
      order: 0,
      text: "The present discussion is a contribution to the understanding of programming.",
    }),
  ),
  false,
);
assert.equal(
  isNoiseBlock(
    block({
      id: "6",
      kind: "paragraph",
      page: 1,
      order: 0,
      text: "Here is Peter Naur's way of saying it.",
    }),
  ),
  false,
);
assert.equal(
  isNoiseBlock(
    block({
      id: "7",
      kind: "paragraph",
      page: 12,
      order: 0,
      text: "Kent E a design design 0 metapho program",
      bbox: { left: 0.91, top: 0.6, width: 0.07, height: 0.08 },
    }),
  ),
  true,
);

// --- join ---
const joined = joinBrokenParagraphs([
  block({
    id: "a",
    kind: "paragraph",
    page: 2,
    order: 0,
    text: "This is an example of how the",
  }),
  block({
    id: "b",
    kind: "paragraph",
    page: 3,
    order: 1,
    text: "full program text and additional documentation is insufficient.",
  }),
]);
assert.equal(joined.length, 1);
assert.match(joined[0]!.text ?? "", /how the full program/);

// --- cleanup integration ---
const doc: PaperDocument = {
  meta: {
    title: "Test",
    sourceFileName: "t.pdf",
    pageCount: 1,
    createdAt: new Date().toISOString(),
    engine: "textract",
  },
  blocks: [
    block({ id: "t", kind: "title", page: 1, order: 0, text: "TITLE" }),
    block({ id: "n", kind: "paragraph", page: 1, order: 1, text: "e" }),
    block({
      id: "p",
      kind: "paragraph",
      page: 1,
      order: 2,
      text: "program- ming as theory building is hard.",
    }),
  ],
};
const cleaned = cleanupDocument(doc);
assert.equal(cleaned.blocks.length, 2);
assert.equal(cleaned.blocks[1]!.text, "programming as theory building is hard.");

// --- column split ---
const mk = (left: number, width: number, page = 1): Block => ({
  Id: `${left}-${width}`,
  Page: page,
  BlockType: "LAYOUT_TEXT",
  Geometry: { BoundingBox: { Left: left, Top: 0.2, Width: width, Height: 0.1 } },
});
const twoCol = [
  mk(0.1, 0.3),
  mk(0.12, 0.28),
  mk(0.11, 0.29),
  mk(0.55, 0.3),
  mk(0.56, 0.28),
  mk(0.54, 0.32),
];
const split = detectColumnSplit(twoCol);
assert.ok(split != null && split > 0.35 && split < 0.65, `split=${split}`);
assert.equal(detectColumnSplit([mk(0.2, 0.6), mk(0.2, 0.55), mk(0.22, 0.5)]), null);

console.log("cleanup/ir unit checks passed");
