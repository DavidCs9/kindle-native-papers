"""Textract LAYOUT blocks → PaperDocument intermediate representation."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from converter.cleanup import dehyphenate_text
from converter.types import BlockKind, BoundingBox, DocumentBlock, DocumentMeta, PaperDocument

# Textract JSON blocks are plain dicts
TextractBlock = dict[str, Any]


def _layout_kind(block_type: str | None) -> BlockKind | None:
    match block_type:
        case "LAYOUT_TITLE":
            return "title"
        case "LAYOUT_SECTION_HEADER":
            return "heading"
        case "LAYOUT_TEXT":
            return "paragraph"
        case "LAYOUT_LIST":
            return "list_item"
        case "LAYOUT_FIGURE":
            return "figure"
        case "LAYOUT_HEADER":
            return "header"
        case "LAYOUT_FOOTER":
            return "footer"
        case "LAYOUT_TABLE" | "LAYOUT_KEY_VALUE":
            return "other"
        case _:
            return None


def _bbox_from_block(block: TextractBlock) -> BoundingBox | None:
    box = (block.get("Geometry") or {}).get("BoundingBox")
    if not box:
        return None
    return BoundingBox(
        left=float(box.get("Left") or 0),
        top=float(box.get("Top") or 0),
        width=float(box.get("Width") or 0),
        height=float(box.get("Height") or 0),
    )


def _top_of(block: TextractBlock) -> float:
    return float(((block.get("Geometry") or {}).get("BoundingBox") or {}).get("Top") or 0)


def _left_of(block: TextractBlock) -> float:
    return float(((block.get("Geometry") or {}).get("BoundingBox") or {}).get("Left") or 0)


def _width_of(block: TextractBlock) -> float:
    return float(((block.get("Geometry") or {}).get("BoundingBox") or {}).get("Width") or 0)


def _center_x(block: TextractBlock) -> float:
    return _left_of(block) + _width_of(block) / 2


def detect_column_split(blocks: list[TextractBlock]) -> float | None:
    """
    Detect a vertical gutter between columns from block center-x histogram.
    Returns the split x in [0,1], or None for single-column pages.
    """
    centers = sorted(x for x in (_center_x(b) for b in blocks) if 0.05 < x < 0.95)
    if len(centers) < 4:
        return None

    best_gap = 0.0
    best_mid = 0.5
    for i in range(len(centers) - 1):
        gap = centers[i + 1] - centers[i]
        mid = (centers[i + 1] + centers[i]) / 2
        if mid < 0.28 or mid > 0.72:
            continue
        if gap > best_gap:
            best_gap = gap
            best_mid = mid
    if best_gap < 0.08:
        return None

    left_count = sum(1 for x in centers if x < best_mid)
    right_count = len(centers) - left_count
    if left_count < 2 or right_count < 2:
        return None
    return best_mid


def is_spanning_block(block: TextractBlock, split: float) -> bool:
    """Full-width or truly gutter-crossing / centered band blocks (title, authors)."""
    box = (block.get("Geometry") or {}).get("BoundingBox")
    if not box:
        return False
    left = float(box.get("Left") or 0)
    width = float(box.get("Width") or 0)
    right = left + width
    cx = left + width / 2
    if width >= 0.45:
        return True
    # Centered bands (author lines, subtitles) — not regular column text
    if width >= 0.2 and abs(cx - 0.5) <= 0.1:
        return True
    # Must deeply cross the gutter into both columns
    crosses_deeply = left < split - 0.05 and right > split + 0.05
    if not crosses_deeply:
        return False
    return split - left >= 0.15 and right - split >= 0.15


def sort_page_reading_order(
    blocks: list[TextractBlock],
    split: float | None,
) -> list[TextractBlock]:
    """
    Reading order for a single page:
    1) Header spanning bands above column body (title/authors)
    2) Left column top→bottom
    3) Right column top→bottom
    4) Mid/late spanning blocks (figures) after column text
    """
    content = [
        b
        for b in blocks
        if b.get("BlockType")
        not in ("LAYOUT_HEADER", "LAYOUT_FOOTER", "LAYOUT_PAGE_NUMBER")
    ]
    if len(content) <= 1:
        return list(content)
    if split is None:
        return sorted(content, key=lambda b: (_top_of(b), _left_of(b)))

    spans = [b for b in content if is_spanning_block(b, split)]
    columnar = [b for b in content if not is_spanning_block(b, split)]
    first_col_top = min((_top_of(b) for b in columnar), default=1.0)

    # Figures always trail page text; only title/author bands stay in the header.
    header_spans = sorted(
        [
            b
            for b in spans
            if b.get("BlockType") != "LAYOUT_FIGURE" and _top_of(b) < first_col_top - 0.008
        ],
        key=lambda b: (_top_of(b), _left_of(b)),
    )
    body_spans = sorted(
        [
            b
            for b in spans
            if b.get("BlockType") == "LAYOUT_FIGURE" or _top_of(b) >= first_col_top - 0.008
        ],
        key=lambda b: (_top_of(b), _left_of(b)),
    )

    left = sorted(
        [b for b in columnar if _center_x(b) < split],
        key=lambda b: (_top_of(b), _left_of(b)),
    )
    right = sorted(
        [b for b in columnar if _center_x(b) >= split],
        key=lambda b: (_top_of(b), _left_of(b)),
    )

    return [*header_spans, *left, *right, *body_spans]


def sort_blocks_reading_order(
    blocks: list[TextractBlock],
    split_by_page: dict[int, float | None],
) -> list[TextractBlock]:
    """Multi-page stable sort using per-page reading order."""
    by_page: dict[int, list[TextractBlock]] = {}
    for block in blocks:
        page = int(block.get("Page") or 1)
        by_page.setdefault(page, []).append(block)
    out: list[TextractBlock] = []
    for page in sorted(by_page.keys()):
        out.extend(sort_page_reading_order(by_page.get(page, []), split_by_page.get(page)))
    return out


def _child_text(block: TextractBlock, by_id: dict[str, TextractBlock]) -> str:
    raw = (block.get("Text") or "").strip()
    if raw:
        return dehyphenate_text(raw)
    child_ids: list[str] = []
    for relation in block.get("Relationships") or []:
        if relation.get("Type") == "CHILD":
            child_ids = list(relation.get("Ids") or [])
            break
    parts: list[str] = []
    for cid in child_ids:
        child = by_id.get(cid)
        if not child:
            continue
        piece = ""
        if child.get("BlockType") == "LINE" and child.get("Text"):
            piece = str(child["Text"]).strip()
        elif child.get("BlockType") == "WORD" and child.get("Text"):
            piece = str(child["Text"]).strip()
        else:
            piece = _child_text(child, by_id)
        if not piece:
            continue
        if parts and re.search(r"[A-Za-z]-$", parts[-1]) and re.match(r"^[a-z]", piece):
            parts[-1] = f"{parts[-1][:-1]}{piece}"
        else:
            parts.append(piece)
    return dehyphenate_text(re.sub(r"\s+", " ", " ".join(parts)).strip())


def _guess_heading_level(text: str, kind: BlockKind) -> int | None:
    if kind == "title":
        return 1
    if kind != "heading":
        return None
    if re.match(r"^\d+(\.\d+){2,}", text):
        return 3
    if re.match(r"^\d+\.\d+", text):
        return 2
    if re.match(r"^\d+\.?\s", text) or re.match(r"^[IVXLC]+\.", text):
        return 2
    if len(text) <= 60 and text == text.upper():
        return 2
    return 2


def textract_blocks_to_document(
    *,
    blocks: list[TextractBlock],
    source_file_name: str,
    title_hint: str | None = None,
) -> PaperDocument:
    """
    Prefer LAYOUT_* blocks when present. Fall back to LINE blocks sorted by reading order.
    """
    by_id = {str(block.get("Id") or ""): block for block in blocks}
    layout_blocks = [b for b in blocks if str(b.get("BlockType") or "").startswith("LAYOUT_")]

    page_count = max((int(b.get("Page") or 1) for b in blocks), default=1)
    document_blocks: list[DocumentBlock] = []
    order = 0

    if layout_blocks:
        by_page: dict[int, list[TextractBlock]] = {}
        for block in layout_blocks:
            page = int(block.get("Page") or 1)
            by_page.setdefault(page, []).append(block)
        split_by_page: dict[int, float | None] = {}
        for page, page_blocks in by_page.items():
            textish = [
                b
                for b in page_blocks
                if _layout_kind(b.get("BlockType"))
                in ("paragraph", "heading", "title", "list_item")
            ]
            # Exclude wide spanning candidates from split detection
            pool = textish if len(textish) >= 4 else page_blocks
            for_split = [b for b in pool if _width_of(b) < 0.42]
            split_by_page[page] = detect_column_split(
                for_split if len(for_split) >= 4 else textish
            )

        sorted_blocks = sort_blocks_reading_order(layout_blocks, split_by_page)

        for block in sorted_blocks:
            kind = _layout_kind(block.get("BlockType"))
            if not kind:
                continue
            if kind in ("header", "footer"):
                continue
            text = None if kind == "figure" else _child_text(block, by_id)
            if kind != "figure" and not text:
                continue
            bid = str(block.get("Id") or f"b-{order}")
            document_blocks.append(
                DocumentBlock(
                    id=bid,
                    kind=kind,
                    text=text,
                    page=int(block.get("Page") or 1),
                    order=order,
                    bbox=_bbox_from_block(block),
                    confidence=float(block["Confidence"])
                    if block.get("Confidence") is not None
                    else None,
                    level=_guess_heading_level(text, kind) if text else None,
                )
            )
            order += 1
    else:
        lines = [b for b in blocks if b.get("BlockType") == "LINE" and b.get("Text")]
        by_page = {}
        for block in lines:
            page = int(block.get("Page") or 1)
            by_page.setdefault(page, []).append(block)
        split_by_page = {}
        for page, page_blocks in by_page.items():
            for_split = [b for b in page_blocks if _width_of(b) < 0.42]
            split_by_page[page] = detect_column_split(
                for_split if len(for_split) >= 4 else page_blocks
            )
        sorted_blocks = sort_blocks_reading_order(lines, split_by_page)
        for block in sorted_blocks:
            text = dehyphenate_text(str(block.get("Text") or "").strip())
            if not text:
                continue
            looks_heading = len(text) <= 80 and (
                text == text.upper()
                or bool(re.match(r"^\d+(\.\d+)*\s+\S", text))
                or bool(re.match(r"^[IVXLC]+\.", text))
            )
            document_blocks.append(
                DocumentBlock(
                    id=str(block.get("Id") or f"line-{order}"),
                    kind="heading" if looks_heading else "paragraph",
                    text=text,
                    page=int(block.get("Page") or 1),
                    order=order,
                    bbox=_bbox_from_block(block),
                    confidence=float(block["Confidence"])
                    if block.get("Confidence") is not None
                    else None,
                    level=_guess_heading_level(text, "heading") if looks_heading else None,
                )
            )
            order += 1

    title_from_blocks = next(
        (b.text for b in document_blocks if b.kind == "title" and b.text),
        None,
    )
    if not title_from_blocks:
        title_from_blocks = next(
            (b.text for b in document_blocks if b.kind == "heading" and b.text),
            None,
        )
    if not title_from_blocks:
        title_from_blocks = title_hint or re.sub(
            r"\.pdf$", "", source_file_name, flags=re.IGNORECASE
        )

    return PaperDocument(
        meta=DocumentMeta(
            title=title_from_blocks,
            source_file_name=source_file_name,
            page_count=page_count,
            created_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            engine="textract",
        ),
        blocks=document_blocks,
    )
