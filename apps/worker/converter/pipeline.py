"""End-to-end PDF → EPUB conversion pipeline."""

from __future__ import annotations

import os
import re
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from converter.cleanup import cleanup_document
from converter.epub import build_epub
from converter.figures import PageImage, enrich_figures, write_json
from converter.ir import textract_blocks_to_document
from converter.markdown import document_to_markdown
from converter.textract_client import (
    create_textract_client,
    start_layout_analysis,
    wait_for_analysis,
)
from converter.types import PaperDocument


@dataclass
class ConvertResult:
    document: PaperDocument
    epub_path: str
    markdown_path: str
    ir_path: str
    textract_path: str
    figures_dir: str


@dataclass
class ConvertOptions:
    pdf_bytes: bytes
    source_file_name: str
    work_dir: str
    bucket: str
    s3_key: str | None = None
    region: str | None = None
    skip_upload: bool = False
    page_images: list[PageImage] | None = None
    existing_blocks: list[dict[str, Any]] | None = None
    skip_page_render: bool = False


def _upload_pdf(region: str, bucket: str, key: str, pdf_bytes: bytes) -> None:
    import boto3

    s3 = boto3.client("s3", region_name=region)
    s3.put_object(
        Bucket=bucket,
        Key=key,
        Body=pdf_bytes,
        ContentType="application/pdf",
    )


def render_pdf_pages(
    pdf_path: str | Path,
    out_dir: str | Path,
    dpi: float = 150,
) -> list[PageImage]:
    """Render PDF pages via PyMuPDF (fitz)."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    try:
        import fitz
    except ImportError:
        return []

    try:
        doc = fitz.open(str(pdf_path))
    except Exception:
        return []

    pages: list[PageImage] = []
    zoom = dpi / 72.0
    mat = fitz.Matrix(zoom, zoom)
    try:
        for i, page in enumerate(doc, start=1):
            pix = page.get_pixmap(matrix=mat, alpha=False)
            out = out_dir / f"page-{i:02d}.png"
            pix.save(str(out))
            pages.append(PageImage(page=i, file_path=out))
    finally:
        doc.close()
    return pages


def convert_pdf_to_epub(opts: ConvertOptions | dict[str, Any]) -> ConvertResult:
    """
    Convert a PDF (via Textract LAYOUT blocks) into markdown + EPUB artifacts.

    Accepts ConvertOptions or a plain dict with the same keys (snake_case).
    """
    if isinstance(opts, dict):
        opts = ConvertOptions(
            pdf_bytes=opts["pdf_bytes"],
            source_file_name=opts["source_file_name"],
            work_dir=opts["work_dir"],
            bucket=opts.get("bucket", "unused"),
            s3_key=opts.get("s3_key"),
            region=opts.get("region"),
            skip_upload=bool(opts.get("skip_upload", False)),
            page_images=opts.get("page_images"),
            existing_blocks=opts.get("existing_blocks"),
            skip_page_render=bool(opts.get("skip_page_render", False)),
        )

    region = opts.region or os.environ.get("AWS_REGION") or "us-east-2"
    work_dir = Path(opts.work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    textract_path = work_dir / "textract" / "blocks.json"
    ir_path = work_dir / "document.json"
    markdown_path = work_dir / "document.md"
    figures_dir = work_dir / "figures"
    epub_stem = re.sub(r"\.pdf$", "", opts.source_file_name, flags=re.I)
    epub_path = work_dir / f"{epub_stem}.epub"

    blocks = opts.existing_blocks
    if blocks is None:
        key = opts.s3_key or f"uploads/{int(time.time() * 1000)}-{opts.source_file_name}"
        if not opts.skip_upload:
            _upload_pdf(region, opts.bucket, key, opts.pdf_bytes)
        client = create_textract_client(region)
        job_id = start_layout_analysis(client, opts.bucket, key)
        write_json(work_dir / "textract" / "job.json", {
            "jobId": job_id,
            "bucket": opts.bucket,
            "key": key,
        })
        blocks = wait_for_analysis(client, job_id)

    write_json(textract_path, blocks)
    document = textract_blocks_to_document(
        blocks=blocks,
        source_file_name=opts.source_file_name,
    )
    document = cleanup_document(document)

    page_images = list(opts.page_images or [])
    if not page_images and not opts.skip_page_render:
        pdf_path = work_dir / opts.source_file_name
        pdf_path.write_bytes(opts.pdf_bytes)
        page_images = render_pdf_pages(pdf_path, work_dir / "pages")

    document = enrich_figures(document, page_images, figures_dir)
    write_json(ir_path, document)
    markdown_path.write_text(document_to_markdown(document), encoding="utf-8")
    build_epub(document, figures_dir, epub_path)

    return ConvertResult(
        document=document,
        epub_path=str(epub_path),
        markdown_path=str(markdown_path),
        ir_path=str(ir_path),
        textract_path=str(textract_path),
        figures_dir=str(figures_dir),
    )


def convert_in_temp_dir(**kwargs: Any) -> ConvertResult:
    """Helper for Lambda: write into a fresh temp directory."""
    work_dir = tempfile.mkdtemp(prefix="kindle-papers-")
    opts = dict(kwargs)
    opts["work_dir"] = work_dir
    return convert_pdf_to_epub(opts)
