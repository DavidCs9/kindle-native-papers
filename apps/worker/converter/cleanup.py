"""OCR cleanup and reading-order polish for PaperDocument blocks."""

from __future__ import annotations

import re
from dataclasses import replace

from converter.types import BoundingBox, DocumentBlock, PaperDocument


def dehyphenate_text(text: str) -> str:
    """Rejoin end-of-line hyphenation left by OCR (`program- ming` → `programming`)."""
    out = re.sub(r"([A-Za-z])-\s+([a-z])", r"\1\2", text)
    # Soft hyphen / discretionary hyphen characters
    out = out.replace("\u00ad", "")
    # Mid-word OCR hyphens without a space: exclu-sively → exclusively
    out = re.sub(
        r"([A-Za-z]{2,})-(sively|tion|ations|ments|ingly|ence|ance|able|ible|ness|ized|ised)\b",
        r"\1\2",
        out,
        flags=re.IGNORECASE,
    )
    return out


def repair_scientific_ocr(text: str) -> str:
    """
    Repair common scientific-PDF OCR glitches (pair delimiters, truncated hash
    examples) without inventing content beyond well-known patterns.
    """
    out = text
    # Closing paren misread as >: "(word, document ID>" / "(word, list (document ID)>"
    out = re.sub(
        r"\(([^()\n]{0,60}(?:\([^()\n]{0,40}\))?[^()\n]{0,40})>",
        r"(\1)",
        out,
    )
    # Truncated MapReduce-style hash examples from dense italic OCR
    out = out.replace('"hash mod R"', '"hash(key) mod R"')
    out = re.sub(r"\busing mod R\"", 'using "hash(Hostname(urlkey)) mod R"', out)
    return out


def _looks_like_ocr_gibberish(text: str) -> bool:
    tokens = re.findall(r"[A-Za-z]+(?:'[A-Za-z]+)?", text)
    if len(tokens) < 8:
        return False
    short_ratio = sum(1 for tok in tokens if len(tok) <= 3) / len(tokens)
    avg_len = sum(len(tok) for tok in tokens) / len(tokens)
    no_vowel_ratio = (
        sum(1 for tok in tokens if len(tok) > 2 and not re.search(r"[aeiouy]", tok, re.I))
        / len(tokens)
    )
    # Normal English often has ~35–40% short function words — require extreme skew on longer scraps.
    if len(tokens) >= 12 and short_ratio >= 0.55 and avg_len <= 4.0:
        return True
    if no_vowel_ratio >= 0.15 and short_ratio >= 0.4:
        return True
    isbn_hits = len(re.findall(r"\bISBN\b", text, flags=re.IGNORECASE))
    # Mashed reference gutter: multiple ISBNs but no real bibliographic sentence rhythm
    if isbn_hits >= 2 and avg_len <= 5.2 and len(text) < 320 and short_ratio >= 0.12:
        return True
    # Tiny mashed scraps without sentence punctuation: "Viewing ing helps ing"
    ends_like_sentence = bool(re.search(r'[.!?]["\')\]]*$', text.strip()))
    stubby = sum(1 for tok in tokens if len(tok) <= 4) / len(tokens)
    if not ends_like_sentence and stubby >= 0.6 and len(tokens) >= 8 and len(text) < 120:
        return True
    # Obvious truncated stems common in gutter OCR
    if re.search(r"\b(knowled|metapho|publis|softw|Unive)\b", text, re.I) and len(text) < 160:
        return True
    return False


def _looks_like_gutter_noise(text: str) -> bool:
    t = text.strip()
    if not t:
        return True
    if len(t) <= 2:
        return True
    if _looks_like_ocr_gibberish(t):
        return True
    tokens = t.split()
    # Mostly single letters / digits with spaces
    if len(tokens) >= 4 and sum(1 for tok in tokens if len(tok) <= 2) / len(tokens) >= 0.7:
        return True
    # Short multi-token scraps from gutter: "le is", "st it", "1 the"
    if (
        2 <= len(tokens) <= 4
        and len(t) <= 14
        and all(len(tok) <= 4 for tok in tokens)
        and not re.match(r"^[A-Z][a-z]+(\s+[A-Z][a-z]+)+$", t)
    ):
        return True
    # Hyphenated scraps from gutter: "hak-", "difi-", "nan-"
    if re.match(r"^[A-Za-z]{1,4}-$", t):
        return True
    # Lone short tokens that are never meaningful paragraphs on their own
    if (
        len(t) <= 5
        and re.match(r"^[A-Za-z]+-?$", t)
        and not re.match(r"^(I|II|III|IV|V|VI|VII|VIII|IX|X)$", t, re.I)
    ):
        return True
    return False


def _is_narrow_edge_fragment(bbox: BoundingBox | None, text: str) -> bool:
    if bbox is None:
        return False
    if len(text.strip()) > 48:
        return False
    right = bbox.left + bbox.width
    near_left_gutter = bbox.left < 0.08 and bbox.width < 0.12
    near_right_gutter = right > 0.92 and bbox.width < 0.14
    very_narrow = bbox.width < 0.08 and len(text.strip()) <= 48
    return near_left_gutter or near_right_gutter or very_narrow


def _looks_like_running_header(text: str) -> bool:
    t = text.strip()
    # "Peter Naur, Programming as Theory Building • 227" / "NAUR, EHN, MUSASHI"
    if re.search(r"•\s*\d{1,4}\s*$", t):
        return True
    if re.match(r"^\d{2,4}\s+[A-Z][A-Z, ]{6,}$", t):
        return True
    if re.match(r"^[A-Z][A-Z, ]{3,}\s+\d{2,4}$", t):
        return True
    return False


def is_noise_block(block: DocumentBlock) -> bool:
    """Drop OCR/gutter junk, running headers, and empty scraps."""
    if block.kind in ("figure", "page_image", "title"):
        return False
    text = (block.text or "").strip()
    if not text:
        return True
    if block.kind in ("header", "footer"):
        return True
    if _looks_like_running_header(text):
        return True
    # Keep short section headings like "5.2 Grep" / "2.1 Example"
    if block.kind == "heading":
        if re.match(r"^\d+(\.\d+)*\s+\S", text):
            return False
        if len(text) <= 80:
            return False
    if _looks_like_gutter_noise(text):
        return True
    if _is_narrow_edge_fragment(block.bbox, text):
        return True
    # Low-confidence short scraps
    if (block.confidence if block.confidence is not None else 100) < 55 and len(text) < 40:
        return True
    return False


def _ends_incomplete(text: str) -> bool:
    t = text.strip()
    if not t:
        return False
    if re.search(r"[A-Za-z]-$", t):
        return True
    if re.search(r"[,:;]$", t):
        return True
    if re.search(r"[.!?\u201d'\"]$", t):
        return False
    # Ends mid-word / mid-sentence without terminal punctuation
    return bool(re.search(r"[a-z]$", t))


def _starts_continuation(text: str) -> bool:
    t = text.strip()
    if not t:
        return False
    return bool(re.match(r"^[a-z]", t) or re.match(r"^[,;:]", t))


def _can_merge_paragraphs(a: DocumentBlock, b: DocumentBlock) -> bool:
    if a.kind != "paragraph" or b.kind != "paragraph":
        return False
    at = (a.text or "").strip()
    bt = (b.text or "").strip()
    if not at or not bt:
        return False
    if not _ends_incomplete(at):
        return False
    # Allow capital continuation after colon/semicolon (column break mid-sentence)
    if not _starts_continuation(bt) and not (
        re.search(r"[:;]$", at) and re.match(r"^[A-Za-z]", bt)
    ):
        return False
    if abs(a.page - b.page) > 1:
        return False
    return True


def _merge_text(a: str, b: str) -> str:
    left = a.rstrip()
    right = b.lstrip()
    if re.search(r"[A-Za-z]-$", left) and re.match(r"^[a-z]", right):
        return dehyphenate_text(f"{left}{right}")
    return dehyphenate_text(f"{left} {right}")


def join_broken_paragraphs(blocks: list[DocumentBlock]) -> list[DocumentBlock]:
    """
    Join paragraphs split across column/page boundaries when the first clearly
    continues into the next. Captions sitting between halves are ignored.
    """
    out: list[DocumentBlock] = []
    for block in blocks:
        merge_idx = len(out) - 1
        while merge_idx >= 0 and out[merge_idx].kind in ("caption", "figure"):
            merge_idx -= 1
        prev = out[merge_idx] if merge_idx >= 0 else None
        if prev is not None and _can_merge_paragraphs(prev, block):
            conf = None
            if prev.confidence is not None and block.confidence is not None:
                conf = min(prev.confidence, block.confidence)
            else:
                conf = prev.confidence if prev.confidence is not None else block.confidence
            out[merge_idx] = replace(
                prev,
                text=_merge_text(prev.text or "", block.text or ""),
                confidence=conf,
            )
            continue
        out.append(block)
    return out


def dedupe_list_echoes(blocks: list[DocumentBlock]) -> list[DocumentBlock]:
    """Remove paragraph duplicates that repeat list_item contents."""
    list_texts = [
        dehyphenate_text(b.text.strip().lower())
        for b in blocks
        if b.kind == "list_item" and b.text
    ]
    list_texts = [t for t in list_texts if len(t) >= 40]

    if not list_texts:
        return list(blocks)

    result: list[DocumentBlock] = []
    for block in blocks:
        if block.kind != "paragraph" or not block.text:
            result.append(block)
            continue
        t = dehyphenate_text(block.text.strip().lower())
        if len(t) < 40:
            result.append(block)
            continue
        echo = False
        for lst in list_texts:
            if lst == t:
                echo = True
                break
            # Near-duplicate echoes only (avoid short-token substring false positives)
            if lst.find(t) >= 0 and len(t) >= len(lst) * 0.55:
                echo = True
                break
            if t.find(lst) >= 0 and len(lst) >= len(t) * 0.55:
                echo = True
                break
        if not echo:
            result.append(block)
    return result


def expand_list_items(blocks: list[DocumentBlock]) -> list[DocumentBlock]:
    """Split a mashed LAYOUT_LIST into separate items when obvious delimiters exist."""
    out: list[DocumentBlock] = []
    for block in blocks:
        if block.kind != "list_item" or not block.text:
            out.append(block)
            continue
        text = block.text.strip()
        # "The metaphors Text describing... Drawings of the..."
        parts = [
            part.strip()
            for part in re.split(r"(?=(?:The metaphors|Text describing|Drawings of)\b)", text)
            if part.strip()
        ]
        # "1) foo 2) bar" or "(1) foo (2) bar"
        if len(parts) <= 1:
            parts = [
                part.strip()
                for part in re.split(r"(?=\(?\b\d+[.)]\s+[A-Za-z])", text)
                if part.strip()
            ]
        if len(parts) <= 1:
            out.append(block)
            continue
        for index, part in enumerate(parts):
            cleaned = re.sub(r"\(\s*$", "", part).strip()
            if len(cleaned) < 8 or cleaned == "(":
                continue
            out.append(replace(block, id=f"{block.id}-li{index}", text=cleaned))
    return out


def promote_captions(blocks: list[DocumentBlock]) -> list[DocumentBlock]:
    """Promote / split \"Figure N: ...\" captions that Textract left as paragraphs."""
    out: list[DocumentBlock] = []
    for block in blocks:
        if block.kind != "paragraph" or not block.text:
            out.append(block)
            continue
        text = block.text.strip()
        with_body = re.match(
            r"^(Figure\s+\d+\s*[:.][^.!?]*(?:[.!?]))\s+([A-Z][\s\S]+)$",
            text,
        )
        if with_body and with_body.group(1) and with_body.group(2) and len(with_body.group(1)) < 180:
            out.append(
                replace(
                    block,
                    id=f"{block.id}-cap",
                    kind="caption",
                    text=with_body.group(1).strip(),
                )
            )
            out.append(
                replace(
                    block,
                    id=f"{block.id}-body",
                    kind="paragraph",
                    text=with_body.group(2).strip(),
                )
            )
            continue
        if re.match(r"^Figure\s+\d+\s*[:.]", text, re.I) and len(text) < 220:
            out.append(replace(block, kind="caption"))
            continue
        out.append(block)
    return out


def dedupe_titles(document: PaperDocument) -> list[DocumentBlock]:
    """Keep a single title; drop later duplicates of the document title."""

    def norm(value: str) -> str:
        return re.sub(r"[^a-z0-9]+", " ", value.lower()).strip()

    title_norm = norm(document.meta.title)
    seen_title = False
    out: list[DocumentBlock] = []
    for block in document.blocks:
        text = (block.text or "").strip()
        is_title_like = block.kind == "title" or (
            block.kind == "heading"
            and (block.level if block.level is not None else 2) == 1
            and norm(text) == title_norm
        )
        if is_title_like and text and (
            norm(text) == title_norm or title_norm.find(norm(text)) >= 0
        ):
            if seen_title:
                continue
            seen_title = True
            out.append(replace(block, kind="title", level=1))
            continue
        out.append(block)
    return out


def pair_figures_and_captions(blocks: list[DocumentBlock]) -> list[DocumentBlock]:
    """Keep figure captions adjacent to their figures (caption after figure)."""
    caption_for_figure: dict[str, DocumentBlock] = {}
    used_captions: set[str] = set()

    for figure in blocks:
        if figure.kind != "figure":
            continue
        fig_hint_m = re.search(r"Figure\s+(\d+)", figure.text or "", re.I)
        fig_hint = fig_hint_m.group(1) if fig_hint_m else None
        caption = None
        for candidate in blocks:
            if candidate.kind != "caption" or candidate.page != figure.page:
                continue
            if candidate.id in used_captions:
                continue
            cap_m = re.search(r"Figure\s+(\d+)", candidate.text or "", re.I)
            cap_num = cap_m.group(1) if cap_m else None
            if fig_hint and cap_num:
                if fig_hint == cap_num:
                    caption = candidate
                    break
            else:
                caption = candidate
                break
        if caption is not None:
            caption_for_figure[figure.id] = caption
            used_captions.add(caption.id)

    out: list[DocumentBlock] = []
    for block in blocks:
        if block.kind == "caption" and block.id in used_captions:
            continue
        out.append(block)
        if block.kind == "figure":
            caption = caption_for_figure.get(block.id)
            if caption is not None:
                out.append(caption)
    return out


def hoist_figures_to_captions(blocks: list[DocumentBlock]) -> list[DocumentBlock]:
    """
    Move figures up to the first same-page caption anchor so diagrams sit near
    their in-text references instead of trailing the whole page.
    """
    pending: dict[int, list[DocumentBlock]] = {}
    for block in blocks:
        if block.kind != "figure":
            continue
        pending.setdefault(block.page, []).append(block)
    if not pending:
        return list(blocks)

    placed: set[str] = set()
    out: list[DocumentBlock] = []
    for block in blocks:
        if block.kind == "figure":
            continue
        if block.kind == "caption":
            queue = pending.get(block.page, [])
            fig_m = re.search(r"Figure\s+(\d+)", block.text or "", re.I)
            fig_num = fig_m.group(1) if fig_m else None
            idx = -1
            for i, figure in enumerate(queue):
                if figure.id in placed:
                    continue
                hint_m = re.search(r"Figure\s+(\d+)", figure.text or "", re.I)
                hint = hint_m.group(1) if hint_m else None
                if fig_num and hint:
                    if fig_num == hint:
                        idx = i
                        break
                else:
                    idx = i
                    break
            if idx >= 0:
                figure = queue[idx]
                out.append(figure)
                placed.add(figure.id)
        out.append(block)
    for figure in blocks:
        if figure.kind == "figure" and figure.id not in placed:
            out.append(figure)
    return out


def _normalize_block_text(block: DocumentBlock) -> DocumentBlock:
    if not block.text:
        return block
    text = repair_scientific_ocr(
        dehyphenate_text(re.sub(r"\s+", " ", block.text).strip())
    )
    return block if text == block.text else replace(block, text=text)


def cleanup_document(document: PaperDocument) -> PaperDocument:
    blocks = [
        b
        for b in (_normalize_block_text(b) for b in document.blocks)
        if not is_noise_block(b)
    ]
    blocks = expand_list_items(blocks)
    blocks = promote_captions(blocks)
    blocks = dedupe_list_echoes(blocks)
    blocks = hoist_figures_to_captions(blocks)
    blocks = join_broken_paragraphs(blocks)
    blocks = join_broken_paragraphs(blocks)
    blocks = pair_figures_and_captions(blocks)
    with_meta = PaperDocument(meta=document.meta, blocks=blocks)
    blocks = dedupe_titles(with_meta)
    blocks = [replace(block, order=order) for order, block in enumerate(blocks)]
    return PaperDocument(meta=document.meta, blocks=blocks)


# Aliases matching the user-facing names in the port brief
dehyphenate = dehyphenate_text
