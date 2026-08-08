"""Basic unit tests for cleanup helpers."""

from __future__ import annotations

import sys
from pathlib import Path

# Allow `python -m pytest` / direct run with apps/worker on sys.path
_WORKER = Path(__file__).resolve().parents[1]
if str(_WORKER) not in sys.path:
    sys.path.insert(0, str(_WORKER))

from converter.cleanup import dehyphenate_text, is_noise_block
from converter.types import BoundingBox, DocumentBlock


def _block(**kwargs) -> DocumentBlock:
    defaults = {"id": "1", "kind": "paragraph", "page": 1, "order": 0}
    defaults.update(kwargs)
    return DocumentBlock(**defaults)  # type: ignore[arg-type]


def test_dehyphenate() -> None:
    assert dehyphenate_text("program- ming") == "programming"
    assert dehyphenate_text("modifi- cations of programs") == "modifications of programs"
    assert dehyphenate_text("state-of-the-art") == "state-of-the-art"
    assert dehyphenate_text("XP's metaphor") == "XP's metaphor"
    assert dehyphenate_text("exclu-sively") == "exclusively"


def test_noise_blocks() -> None:
    assert is_noise_block(_block(text="e")) is True
    assert is_noise_block(_block(text="hak-")) is True
    assert is_noise_block(_block(text="S e 3 1 1 S ) 3 a d e e e e 1, D")) is True
    assert (
        is_noise_block(
            _block(
                text="The present discussion is a contribution to the understanding of programming."
            )
        )
        is False
    )
    assert (
        is_noise_block(
            _block(
                text="Kent E a design design 0 metapho program",
                bbox=BoundingBox(left=0.91, top=0.6, width=0.07, height=0.08),
            )
        )
        is True
    )
    assert is_noise_block(_block(kind="figure", text="")) is False
    assert is_noise_block(_block(kind="title", text="TITLE")) is False


if __name__ == "__main__":
    test_dehyphenate()
    test_noise_blocks()
    print("test_cleanup passed")
