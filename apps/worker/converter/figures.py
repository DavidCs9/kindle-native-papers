"""Crop layout figures from rendered page images using Pillow."""

from __future__ import annotations

import json
import math
from dataclasses import replace
from pathlib import Path

from converter.types import DocumentBlock, PaperDocument


class PageImage:
    """A rendered PDF page PNG with 1-indexed page number."""

    __slots__ = ("page", "file_path")

    def __init__(self, page: int, file_path: str | Path) -> None:
        self.page = page
        self.file_path = str(file_path)


def _area(block: DocumentBlock) -> float:
    box = block.bbox
    if not box:
        return 0.0
    return box.width * box.height


def _crop_region(
    page_path: Path,
    left: int,
    top: int,
    crop_width: int,
    crop_height: int,
    out_path: Path,
) -> bool:
    try:
        from PIL import Image
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("Pillow is required for figure enrichment") from exc

    with Image.open(page_path) as im:
        width, height = im.size
        if width <= 0 or height <= 0:
            return False
        left = max(0, left)
        top = max(0, top)
        right = min(width, left + crop_width)
        bottom = min(height, top + crop_height)
        if right - left < 2 or bottom - top < 2:
            return False
        cropped = im.crop((left, top, right, bottom))
        out_path.parent.mkdir(parents=True, exist_ok=True)
        cropped.save(out_path, format="PNG")
    return True


def _resize_page_region(
    page_path: Path,
    out_path: Path,
    *,
    max_width: int = 1200,
    box_left: float | None = None,
    box_top: float | None = None,
    box_width: float | None = None,
    box_height: float | None = None,
) -> bool:
    """Attach a best-effort page (or bbox) region when a precise crop fails."""
    try:
        from PIL import Image
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("Pillow is required for figure enrichment") from exc

    with Image.open(page_path) as im:
        width, height = im.size
        if width <= 0 or height <= 0:
            return False
        if (
            box_left is not None
            and box_top is not None
            and box_width is not None
            and box_height is not None
            and box_width > 0
            and box_height > 0
        ):
            left = max(0, int(box_left * width))
            top = max(0, int(box_top * height))
            right = min(width, left + max(1, int(box_width * width)))
            bottom = min(height, top + max(1, int(box_height * height)))
            # Expand tiny regions so Kindle still gets a visible crop
            if right - left < 20:
                pad = (20 - (right - left)) // 2 + 1
                left = max(0, left - pad)
                right = min(width, right + pad)
            if bottom - top < 20:
                pad = (20 - (bottom - top)) // 2 + 1
                top = max(0, top - pad)
                bottom = min(height, bottom + pad)
            region = im.crop((left, top, right, bottom))
        else:
            region = im.copy()
        if region.width > max_width:
            ratio = max_width / region.width
            region = region.resize(
                (max_width, max(1, int(region.height * ratio))),
                Image.Resampling.LANCZOS,
            )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        region.save(out_path, format="PNG")
    return True


def enrich_figures(
    document: PaperDocument,
    page_images: list[PageImage],
    output_dir: str | Path,
) -> PaperDocument:
    """
    Crop layout figures when bbox is usable.

    CRITICAL vs TS: never silently drop figures without images. Always keep
    figure blocks; set image_path when a crop (or best-effort page region)
    succeeds. Only leave image_path unset when no page image exists at all.
    """
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    by_page = {image.page: Path(image.file_path) for image in page_images}
    blocks: list[DocumentBlock] = []
    figure_index = 0
    pages_with_cropped_figure: set[int] = set()

    for block in document.blocks:
        if block.kind != "figure":
            blocks.append(block)
            continue

        page_path = by_page.get(block.page)
        box = block.bbox
        usable_crop = (
            page_path is not None
            and page_path.is_file()
            and box is not None
            and box.width >= 0.08
            and box.height >= 0.08
            and _area(block) >= 0.01
        )

        if usable_crop and page_path is not None and box is not None:
            try:
                from PIL import Image

                with Image.open(page_path) as im:
                    width, height = im.size
            except OSError:
                width, height = 0, 0
            if width > 0 and height > 0:
                left = max(0, math.floor(box.left * width))
                top = max(0, math.floor(box.top * height))
                crop_width = min(width - left, math.ceil(box.width * width))
                crop_height = min(height - top, math.ceil(box.height * height))
                if crop_width > 20 and crop_height > 20:
                    figure_index += 1
                    file_name = f"fig-{figure_index}-p{block.page}.png"
                    out_path = output_dir / file_name
                    if _crop_region(page_path, left, top, crop_width, crop_height, out_path):
                        pages_with_cropped_figure.add(block.page)
                        blocks.append(
                            replace(
                                block,
                                image_path=f"figures/{file_name}",
                                text=block.text or f"Figure {figure_index}",
                            )
                        )
                        continue

        # Best-effort: page image exists but precise crop failed — still attach a region.
        if page_path is not None and page_path.is_file():
            figure_index += 1
            file_name = f"fig-{figure_index}-p{block.page}.png"
            out_path = output_dir / file_name
            ok = _resize_page_region(
                page_path,
                out_path,
                box_left=box.left if box else None,
                box_top=box.top if box else None,
                box_width=box.width if box else None,
                box_height=box.height if box else None,
            )
            if ok:
                pages_with_cropped_figure.add(block.page)
                blocks.append(
                    replace(
                        block,
                        image_path=f"figures/{file_name}",
                        text=block.text or f"Figure {figure_index}",
                    )
                )
                continue

        # No page image at all — keep the figure block for caption adjacency.
        blocks.append(
            replace(
                block,
                text=block.text or "Figure",
            )
        )

    pages_needing_fallback: set[int] = set()
    for block in blocks:
        if block.kind == "figure" and not block.image_path:
            pages_needing_fallback.add(block.page)

    # Only fall back to full-page scans when a page has essentially no recoverable text.
    text_chars_by_page: dict[int, int] = {}
    for block in blocks:
        if not block.text:
            continue
        if block.kind in ("header", "footer"):
            continue
        text_chars_by_page[block.page] = text_chars_by_page.get(block.page, 0) + len(block.text)

    if (
        not any(b.kind == "figure" and b.image_path for b in blocks)
        and page_images
    ):
        for image in page_images:
            if text_chars_by_page.get(image.page, 0) < 80:
                pages_needing_fallback.add(image.page)

    with_fallbacks = list(blocks)
    order_base = max((b.order for b in with_fallbacks), default=0) + 1

    for page in sorted(pages_needing_fallback):
        if page in pages_with_cropped_figure:
            continue
        page_path = by_page.get(page)
        if page_path is None or not page_path.is_file():
            continue
        file_name = f"page-{page}.png"
        out_path = output_dir / file_name
        if not _resize_page_region(page_path, out_path, max_width=1200):
            continue

        insert_at = len(with_fallbacks)
        for i, b in enumerate(with_fallbacks):
            if b.page == page:
                insert_at = i + 1
        with_fallbacks.insert(
            insert_at,
            DocumentBlock(
                id=f"page-image-{page}",
                kind="page_image",
                page=page,
                order=order_base,
                image_path=f"figures/{file_name}",
                text=f"Page {page} (scan)",
            ),
        )
        order_base += 1

    # Always keep figure blocks (unlike TS which filtered imagePath-less figures).
    return PaperDocument(meta=document.meta, blocks=with_fallbacks)


def write_json(file_path: str | Path, value: object) -> None:
    """Write JSON using camelCase keys to match the TypeScript IR schema."""
    from dataclasses import asdict, is_dataclass

    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)

    key_map = {
        "image_path": "imagePath",
        "source_file_name": "sourceFileName",
        "page_count": "pageCount",
        "created_at": "createdAt",
    }

    def _camelize(obj: object) -> object:
        if is_dataclass(obj) and not isinstance(obj, type):
            raw = asdict(obj)
            return {
                key_map.get(k, k): _camelize(v)
                for k, v in raw.items()
                if v is not None
            }
        if isinstance(obj, list):
            return [_camelize(item) for item in obj]
        if isinstance(obj, dict):
            return {key_map.get(k, k): _camelize(v) for k, v in obj.items()}
        return obj

    path.write_text(json.dumps(_camelize(value), indent=2) + "\n", encoding="utf-8")
