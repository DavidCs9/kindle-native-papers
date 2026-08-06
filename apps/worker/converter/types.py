"""Structured intermediate representation between Textract and EPUB."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

BlockKind = Literal[
    "title",
    "heading",
    "paragraph",
    "list_item",
    "figure",
    "caption",
    "page_image",
    "header",
    "footer",
    "other",
]


@dataclass
class BoundingBox:
    left: float
    top: float
    width: float
    height: float


@dataclass
class DocumentBlock:
    id: str
    kind: BlockKind
    page: int
    order: int
    text: str | None = None
    bbox: BoundingBox | None = None
    confidence: float | None = None
    image_path: str | None = None
    level: int | None = None


@dataclass
class DocumentMeta:
    title: str
    source_file_name: str
    page_count: int
    created_at: str
    engine: Literal["textract"] = "textract"
    authors: list[str] | None = None


@dataclass
class PaperDocument:
    meta: DocumentMeta
    blocks: list[DocumentBlock] = field(default_factory=list)


@dataclass
class TocEntry:
    id: str
    label: str
    href: str
    level: int
