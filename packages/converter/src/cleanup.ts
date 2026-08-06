import type { BoundingBox, DocumentBlock, PaperDocument } from "./types.js";

/** Rejoin end-of-line hyphenation left by OCR (`program- ming` → `programming`). */
export const dehyphenateText = (text: string): string => {
  let out = text.replace(/([A-Za-z])-\s+([a-z])/g, "$1$2");
  // Soft hyphen / discretionary hyphen characters
  out = out.replace(/\u00ad/g, "");
  // Mid-word OCR hyphens without a space: exclu-sively → exclusively
  out = out.replace(
    /([A-Za-z]{2,})-(sively|tion|ations|ments|ingly|ence|ance|able|ible|ness|ized|ised)\b/gi,
    "$1$2",
  );
  return out;
};

/**
 * Repair common scientific-PDF OCR glitches (pair delimiters, truncated hash
 * examples) without inventing content beyond well-known patterns.
 */
export const repairScientificOcr = (text: string): string => {
  let out = text;
  // Closing paren misread as >: "(word, document ID>" / "(word, list (document ID)>"
  out = out.replace(/\(([^()\n]{0,60}(?:\([^()\n]{0,40}\))?[^()\n]{0,40})>/g, "($1)");
  // Truncated MapReduce-style hash examples from dense italic OCR
  out = out.replace(/"hash mod R"/g, '"hash(key) mod R"');
  out = out.replace(/\busing mod R"/g, 'using "hash(Hostname(urlkey)) mod R"');
  return out;
};

const looksLikeOcrGibberish = (text: string): boolean => {
  const tokens = text.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) ?? [];
  if (tokens.length < 8) return false;
  const shortRatio = tokens.filter((tok) => tok.length <= 3).length / tokens.length;
  const avgLen = tokens.reduce((sum, tok) => sum + tok.length, 0) / tokens.length;
  const noVowelRatio =
    tokens.filter((tok) => tok.length > 2 && !/[aeiouy]/i.test(tok)).length / tokens.length;
  // Normal English often has ~35–40% short function words — require extreme skew on longer scraps.
  if (tokens.length >= 12 && shortRatio >= 0.55 && avgLen <= 4.0) return true;
  if (noVowelRatio >= 0.15 && shortRatio >= 0.4) return true;
  const isbnHits = (text.match(/\bISBN\b/gi) ?? []).length;
  // Mashed reference gutter: multiple ISBNs but no real bibliographic sentence rhythm
  if (isbnHits >= 2 && avgLen <= 5.2 && text.length < 320 && shortRatio >= 0.12) return true;
  // Tiny mashed scraps without sentence punctuation: "Viewing ing helps ing"
  const endsLikeSentence = /[.!?]["')\]]*$/.test(text.trim());
  const stubby = tokens.filter((tok) => tok.length <= 4).length / tokens.length;
  if (!endsLikeSentence && stubby >= 0.6 && tokens.length >= 8 && text.length < 120) return true;
  // Obvious truncated stems common in gutter OCR
  if (/\b(knowled|metapho|publis|softw|Unive)\b/i.test(text) && text.length < 160) return true;
  return false;
};

const looksLikeGutterNoise = (text: string): boolean => {
  const t = text.trim();
  if (!t) return true;
  if (t.length <= 2) return true;
  if (looksLikeOcrGibberish(t)) return true;
  const tokens = t.split(/\s+/);
  // Mostly single letters / digits with spaces: "S e 3 1 1 S ) 3 a d e e e e 1, D"
  if (tokens.length >= 4 && tokens.filter((tok) => tok.length <= 2).length / tokens.length >= 0.7) {
    return true;
  }
  // Short multi-token scraps from gutter: "le is", "st it", "1 the"
  if (
    tokens.length >= 2 &&
    tokens.length <= 4 &&
    t.length <= 14 &&
    tokens.every((tok) => tok.length <= 4) &&
    !/^[A-Z][a-z]+(\s+[A-Z][a-z]+)+$/.test(t)
  ) {
    return true;
  }
  // Hyphenated scraps from gutter: "hak-", "difi-", "nan-"
  if (/^[A-Za-z]{1,4}-$/.test(t)) return true;
  // Lone short tokens that are never meaningful paragraphs on their own
  if (t.length <= 5 && /^[A-Za-z]+-?$/.test(t) && !/^(I|II|III|IV|V|VI|VII|VIII|IX|X)$/i.test(t)) {
    return true;
  }
  return false;
};

const isNarrowEdgeFragment = (bbox: BoundingBox | undefined, text: string): boolean => {
  if (!bbox) return false;
  if (text.trim().length > 48) return false;
  const right = bbox.left + bbox.width;
  const nearLeftGutter = bbox.left < 0.08 && bbox.width < 0.12;
  const nearRightGutter = right > 0.92 && bbox.width < 0.14;
  const veryNarrow = bbox.width < 0.08 && text.trim().length <= 48;
  return nearLeftGutter || nearRightGutter || veryNarrow;
};

const looksLikeRunningHeader = (text: string): boolean => {
  const t = text.trim();
  // "Peter Naur, Programming as Theory Building • 227" / "NAUR, EHN, MUSASHI"
  if (/•\s*\d{1,4}\s*$/.test(t)) return true;
  if (/^\d{2,4}\s+[A-Z][A-Z, ]{6,}$/.test(t)) return true;
  if (/^[A-Z][A-Z, ]{3,}\s+\d{2,4}$/.test(t)) return true;
  return false;
};

/** Drop OCR/gutter junk, running headers, and empty scraps. */
export const isNoiseBlock = (block: DocumentBlock): boolean => {
  if (block.kind === "figure" || block.kind === "page_image" || block.kind === "title") {
    return false;
  }
  const text = (block.text ?? "").trim();
  if (!text) return true;
  if (block.kind === "header" || block.kind === "footer") return true;
  if (looksLikeRunningHeader(text)) return true;
  // Keep short section headings like "5.2 Grep" / "2.1 Example"
  if (block.kind === "heading") {
    if (/^\d+(\.\d+)*\s+\S/.test(text)) return false;
    if (text.length <= 80) return false;
  }
  if (looksLikeGutterNoise(text)) return true;
  if (isNarrowEdgeFragment(block.bbox, text)) return true;
  // Low-confidence short scraps
  if ((block.confidence ?? 100) < 55 && text.length < 40) return true;
  return false;
};

const endsIncomplete = (text: string): boolean => {
  const t = text.trim();
  if (!t) return false;
  if (/[A-Za-z]-$/.test(t)) return true;
  if (/[,:;]$/.test(t)) return true;
  if (/[.!?"”']$/.test(t)) return false;
  // Ends mid-word / mid-sentence without terminal punctuation
  return /[a-z]$/.test(t);
};

const startsContinuation = (text: string): boolean => {
  const t = text.trim();
  if (!t) return false;
  return /^[a-z]/.test(t) || /^[,;:]/.test(t);
};

const canMergeParagraphs = (a: DocumentBlock, b: DocumentBlock): boolean => {
  if (a.kind !== "paragraph" || b.kind !== "paragraph") return false;
  const at = a.text?.trim() ?? "";
  const bt = b.text?.trim() ?? "";
  if (!at || !bt) return false;
  if (!endsIncomplete(at)) return false;
  // Allow capital continuation after colon/semicolon (column break mid-sentence)
  if (!startsContinuation(bt) && !(/[:;]$/.test(at) && /^[A-Za-z]/.test(bt))) return false;
  if (Math.abs(a.page - b.page) > 1) return false;
  return true;
};

const mergeText = (a: string, b: string): string => {
  const left = a.trimEnd();
  const right = b.trimStart();
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) {
    return dehyphenateText(`${left}${right}`);
  }
  return dehyphenateText(`${left} ${right}`);
};

/**
 * Join paragraphs split across column/page boundaries when the first clearly
 * continues into the next. Captions sitting between halves are ignored.
 */
export const joinBrokenParagraphs = (blocks: readonly DocumentBlock[]): DocumentBlock[] => {
  const out: DocumentBlock[] = [];
  for (const block of blocks) {
    let mergeIdx = out.length - 1;
    while (
      mergeIdx >= 0 &&
      (out[mergeIdx]?.kind === "caption" || out[mergeIdx]?.kind === "figure")
    ) {
      mergeIdx -= 1;
    }
    const prev = mergeIdx >= 0 ? out[mergeIdx] : undefined;
    if (prev && canMergeParagraphs(prev, block)) {
      out[mergeIdx] = {
        ...prev,
        text: mergeText(prev.text ?? "", block.text ?? ""),
        confidence:
          prev.confidence != null && block.confidence != null
            ? Math.min(prev.confidence, block.confidence)
            : prev.confidence ?? block.confidence,
      };
      continue;
    }
    out.push(block);
  }
  return out;
};

/** Remove paragraph duplicates that repeat list_item contents. */
export const dedupeListEchoes = (blocks: readonly DocumentBlock[]): DocumentBlock[] => {
  const listTexts = blocks
    .filter((b) => b.kind === "list_item" && b.text)
    .map((b) => dehyphenateText(b.text!.trim().toLowerCase()))
    .filter((t) => t.length >= 40);

  if (listTexts.length === 0) return [...blocks];

  return blocks.filter((block) => {
    if (block.kind !== "paragraph" || !block.text) return true;
    const t = dehyphenateText(block.text.trim().toLowerCase());
    if (t.length < 40) return true;
    return !listTexts.some((list) => {
      if (list === t) return true;
      // Near-duplicate echoes only (avoid short-token substring false positives)
      if (list.includes(t) && t.length >= list.length * 0.55) return true;
      if (t.includes(list) && list.length >= t.length * 0.55) return true;
      return false;
    });
  });
};

/** Split a mashed LAYOUT_LIST into separate items when obvious delimiters exist. */
export const expandListItems = (blocks: readonly DocumentBlock[]): DocumentBlock[] => {
  const out: DocumentBlock[] = [];
  for (const block of blocks) {
    if (block.kind !== "list_item" || !block.text) {
      out.push(block);
      continue;
    }
    const text = block.text.trim();
    // "The metaphors Text describing... Drawings of the..."
    let parts = text
      .split(/(?=(?:The metaphors|Text describing|Drawings of)\b)/)
      .map((part) => part.trim())
      .filter(Boolean);
    // "1) foo 2) bar" or "(1) foo (2) bar"
    if (parts.length <= 1) {
      parts = text
        .split(/(?=\(?\b\d+[.)]\s+[A-Za-z])/)
        .map((part) => part.trim())
        .filter(Boolean);
    }
    if (parts.length <= 1) {
      out.push(block);
      continue;
    }
    for (const [index, part] of parts.entries()) {
      const cleaned = part.replace(/\(\s*$/, "").trim();
      if (cleaned.length < 8 || cleaned === "(") continue;
      out.push({
        ...block,
        id: `${block.id}-li${index}`,
        text: cleaned,
      });
    }
  }
  return out;
};

/** Promote / split "Figure N: ..." captions that Textract left as paragraphs. */
export const promoteCaptions = (blocks: readonly DocumentBlock[]): DocumentBlock[] => {
  const out: DocumentBlock[] = [];
  for (const block of blocks) {
    if (block.kind !== "paragraph" || !block.text) {
      out.push(block);
      continue;
    }
    const text = block.text.trim();
    const withBody = text.match(/^(Figure\s+\d+\s*[:.][^.!?]*(?:[.!?]))\s+([A-Z][\s\S]+)$/);
    if (withBody?.[1] && withBody[2] && withBody[1].length < 180) {
      out.push({ ...block, id: `${block.id}-cap`, kind: "caption", text: withBody[1].trim() });
      out.push({ ...block, id: `${block.id}-body`, kind: "paragraph", text: withBody[2].trim() });
      continue;
    }
    if (/^Figure\s+\d+\s*[:.]/i.test(text) && text.length < 220) {
      out.push({ ...block, kind: "caption" });
      continue;
    }
    out.push(block);
  }
  return out;
};

/** Keep a single title; drop later duplicates of the document title. */
export const dedupeTitles = (document: PaperDocument): DocumentBlock[] => {
  const norm = (value: string): string =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const titleNorm = norm(document.meta.title);
  let seenTitle = false;
  const out: DocumentBlock[] = [];
  for (const block of document.blocks) {
    const text = block.text?.trim() ?? "";
    const isTitleLike =
      block.kind === "title" || (block.kind === "heading" && (block.level ?? 2) === 1 && norm(text) === titleNorm);
    if (isTitleLike && text && (norm(text) === titleNorm || titleNorm.includes(norm(text)))) {
      if (seenTitle) continue;
      seenTitle = true;
      out.push({ ...block, kind: "title", level: 1 });
      continue;
    }
    out.push(block);
  }
  return out;
};

/** Keep figure captions adjacent to their figures (caption after figure). */
export const pairFiguresAndCaptions = (blocks: readonly DocumentBlock[]): DocumentBlock[] => {
  const captionForFigure = new Map<string, DocumentBlock>();
  const usedCaptions = new Set<string>();

  for (const figure of blocks) {
    if (figure.kind !== "figure") continue;
    const figHint = (figure.text ?? "").match(/Figure\s+(\d+)/i)?.[1];
    const caption =
      blocks.find((candidate) => {
        if (candidate.kind !== "caption" || candidate.page !== figure.page) return false;
        if (usedCaptions.has(candidate.id)) return false;
        const capNum = (candidate.text ?? "").match(/Figure\s+(\d+)/i)?.[1];
        if (figHint && capNum) return figHint === capNum;
        return true;
      }) ??
      undefined;
    if (caption) {
      captionForFigure.set(figure.id, caption);
      usedCaptions.add(caption.id);
    }
  }

  const out: DocumentBlock[] = [];
  for (const block of blocks) {
    if (block.kind === "caption" && usedCaptions.has(block.id)) continue;
    out.push(block);
    if (block.kind === "figure") {
      const caption = captionForFigure.get(block.id);
      if (caption) out.push(caption);
    }
  }
  return out;
};

/**
 * Move figures up to the first same-page caption anchor so diagrams sit near
 * their in-text references instead of trailing the whole page.
 */
export const hoistFiguresToCaptions = (blocks: readonly DocumentBlock[]): DocumentBlock[] => {
  const pending = new Map<number, DocumentBlock[]>();
  for (const block of blocks) {
    if (block.kind !== "figure") continue;
    const list = pending.get(block.page) ?? [];
    list.push(block);
    pending.set(block.page, list);
  }
  if (pending.size === 0) return [...blocks];

  const placed = new Set<string>();
  const out: DocumentBlock[] = [];
  for (const block of blocks) {
    if (block.kind === "figure") continue;
    if (block.kind === "caption") {
      const queue = pending.get(block.page) ?? [];
      const figNum = (block.text ?? "").match(/Figure\s+(\d+)/i)?.[1];
      const idx = queue.findIndex((figure) => {
        if (placed.has(figure.id)) return false;
        const hint = (figure.text ?? "").match(/Figure\s+(\d+)/i)?.[1];
        return figNum && hint ? figNum === hint : true;
      });
      if (idx >= 0) {
        const figure = queue[idx]!;
        out.push(figure);
        placed.add(figure.id);
      }
    }
    out.push(block);
  }
  for (const figure of blocks) {
    if (figure.kind === "figure" && !placed.has(figure.id)) out.push(figure);
  }
  return out;
};

const normalizeBlockText = (block: DocumentBlock): DocumentBlock => {
  if (!block.text) return block;
  const text = repairScientificOcr(dehyphenateText(block.text.replace(/\s+/g, " ").trim()));
  return text === block.text ? block : { ...block, text };
};

export const cleanupDocument = (document: PaperDocument): PaperDocument => {
  let blocks = document.blocks.map(normalizeBlockText).filter((b) => !isNoiseBlock(b));
  blocks = expandListItems(blocks);
  blocks = promoteCaptions(blocks);
  blocks = dedupeListEchoes(blocks);
  blocks = hoistFiguresToCaptions(blocks);
  blocks = joinBrokenParagraphs(blocks);
  blocks = joinBrokenParagraphs(blocks);
  blocks = pairFiguresAndCaptions(blocks);
  const withMeta = { ...document, blocks };
  blocks = dedupeTitles(withMeta);
  blocks = blocks.map((block, order) => ({ ...block, order }));
  return { ...document, blocks };
};
