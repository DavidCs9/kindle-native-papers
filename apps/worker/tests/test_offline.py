"""Offline conversion against cached Textract blocks (Naur + MapReduce)."""

from __future__ import annotations

import json
import re
import sys
import tempfile
from pathlib import Path

_WORKER = Path(__file__).resolve().parents[1]
_REPO = _WORKER.parent.parent
if str(_WORKER) not in sys.path:
    sys.path.insert(0, str(_WORKER))

from converter.cleanup import cleanup_document
from converter.ir import textract_blocks_to_document
from converter.markdown import document_to_markdown
from converter.pipeline import ConvertOptions, convert_pdf_to_epub


def score_heuristics(md: str, block_count: int) -> dict:
    hyphen_splits = len(re.findall(r"\b([A-Za-z]{2,})-\s+([a-z]{2,})\b", md))
    lines = md.split("\n")
    single_char = sum(1 for ln in lines if re.match(r"^[A-Za-z0-9:]$", ln.strip()))
    title_dup = len(re.findall(r"^# ", md, flags=re.M)) > 1 and (
        (md.split("\n")[0] if md else "___") in md
    )
    meta_leak = bool(re.search(r"Source:.*Pages:.*Engine:", md[:400], flags=re.S))
    score = 9.6
    score -= min(4, hyphen_splits * 0.02)
    score -= min(3, single_char * 0.12)
    if title_dup:
        score -= 0.4
    if meta_leak:
        score -= 0.3
    if block_count < 40:
        score -= 1
    score = max(0, min(10, round(score * 10) / 10))
    return {
        "score": score,
        "hyphenSplits": hyphen_splits,
        "singleChar": single_char,
        "titleDup": title_dup,
        "metaLeak": meta_leak,
        "blockCount": block_count,
    }


def _load_blocks(cache_dir: Path) -> list[dict] | None:
    path = cache_dir / "blocks.json"
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _find_mapreduce_pdf() -> Path | None:
    candidates = [
        *_REPO.glob("artifacts/mapreduce-cache/*.pdf"),
        _REPO / "artifacts/post-pr3-judge/mapreduce/mapreduce-osdi04.pdf",
    ]
    for path in candidates:
        if path.is_file():
            return path
    return None


def test_offline_naur_and_mapreduce() -> None:
    for name in ("naur", "mapreduce"):
        cache_dir = _REPO / "artifacts" / f"{name}-cache"
        blocks = _load_blocks(cache_dir)
        if blocks is None:
            print(f"SKIP {name}: no blocks.json at {cache_dir}")
            continue

        pdf_name = "Naur.pdf" if name == "naur" else "mapreduce-osdi04.pdf"
        document = textract_blocks_to_document(
            blocks=blocks,
            source_file_name=pdf_name,
        )
        document = cleanup_document(document)
        md = document_to_markdown(document)
        heuristics = score_heuristics(md, len(document.blocks))
        print(f"\n=== {name} (cleanup only) ===")
        print(json.dumps(heuristics, indent=2))
        assert len(document.blocks) > 0
        assert document.meta.title

        if name != "mapreduce":
            continue

        pdf_path = _find_mapreduce_pdf()
        if pdf_path is None:
            # Fall back to cache dir pdf if named differently
            pdfs = list(cache_dir.glob("*.pdf"))
            pdf_path = pdfs[0] if pdfs else None
        if pdf_path is None:
            print("SKIP mapreduce full convert: no PDF found")
            continue

        with tempfile.TemporaryDirectory(prefix="py-mr-") as tmp:
            result = convert_pdf_to_epub(
                ConvertOptions(
                    pdf_bytes=pdf_path.read_bytes(),
                    source_file_name=pdf_path.name,
                    work_dir=tmp,
                    bucket="unused",
                    skip_upload=True,
                    existing_blocks=blocks,
                )
            )
            figs_with_images = [
                b
                for b in result.document.blocks
                if b.kind == "figure" and b.image_path
            ]
            print(f"mapreduce figures with imagePath: {len(figs_with_images)}")
            assert len(figs_with_images) >= 1, "expected at least one cropped figure"
            md_full = Path(result.markdown_path).read_text(encoding="utf-8")
            full_heuristics = score_heuristics(md_full, len(result.document.blocks))
            print("=== mapreduce (full convert) ===")
            print(json.dumps(full_heuristics, indent=2))


if __name__ == "__main__":
    test_offline_naur_and_mapreduce()
    print("\ntest_offline passed")
