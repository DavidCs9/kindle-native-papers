"""Markdown serialization and TOC extraction."""

from __future__ import annotations

from converter.types import PaperDocument, TocEntry


def _escape_md(text: str) -> str:
    return text.replace("\r\n", "\n")


def document_to_markdown(document: PaperDocument) -> str:
    lines: list[str] = []
    emitted_title = False

    for block in document.blocks:
        kind = block.kind
        if kind == "title":
            if emitted_title:
                continue
            emitted_title = True
            lines.append(f"# {_escape_md(block.text or document.meta.title)}")
            lines.append("")
        elif kind == "heading":
            level = min(6, max(2, block.level if block.level is not None else 2))
            lines.append(f"{'#' * level} {_escape_md(block.text or '')}")
            lines.append("")
        elif kind == "list_item":
            lines.append(f"- {_escape_md(block.text or '')}")
            lines.append("")
        elif kind == "caption":
            lines.append(f"*{_escape_md(block.text or '')}*")
            lines.append("")
        elif kind in ("figure", "page_image"):
            if block.image_path:
                lines.append(
                    f"![{_escape_md(block.text or 'figure')}]({block.image_path})"
                )
                lines.append("")
        elif kind in ("paragraph", "other"):
            if block.text:
                lines.append(_escape_md(block.text))
                lines.append("")

    if not emitted_title:
        lines.insert(0, "")
        lines.insert(0, f"# {_escape_md(document.meta.title)}")

    return "\n".join(lines).strip() + "\n"


def build_toc(document: PaperDocument) -> list[TocEntry]:
    entries: list[TocEntry] = []
    for block in document.blocks:
        if block.kind not in ("title", "heading"):
            continue
        if not block.text:
            continue
        level = 1 if block.kind == "title" else min(3, block.level if block.level is not None else 2)
        entries.append(
            TocEntry(
                id=block.id,
                label=block.text,
                href=f"content.xhtml#{block.id}",
                level=level,
            )
        )
    return entries
