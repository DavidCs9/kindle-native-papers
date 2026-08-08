"""Minimal EPUB3 writer using stdlib zipfile."""

from __future__ import annotations

import re
import zipfile
from pathlib import Path

from converter.markdown import build_toc
from converter.types import DocumentBlock, PaperDocument

_EBOOK_CSS = """
@page { margin: 0; }
html, body {
  margin: 0;
  padding: 0;
  font-family: Georgia, "Times New Roman", serif;
  font-size: 1em;
  line-height: 1.45;
  color: #000;
  background: #fff;
}
body {
  padding: 0.6em 0.8em;
}
h1, h2, h3, h4 {
  font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
  font-weight: 700;
  line-height: 1.25;
  page-break-after: avoid;
  margin: 1.2em 0 0.5em;
}
h1 { font-size: 1.55em; }
h2 { font-size: 1.25em; }
h3 { font-size: 1.1em; }
p, li {
  margin: 0 0 0.75em;
  text-align: justify;
  hyphens: auto;
}
ul { padding-left: 1.2em; }
.figure, .page-image {
  margin: 1em 0;
  text-align: center;
  page-break-inside: avoid;
}
.figure img, .page-image img {
  max-width: 100%;
  height: auto;
}
.caption {
  font-size: 0.9em;
  font-style: italic;
  margin-top: 0.35em;
}
.meta {
  font-size: 0.9em;
  color: #333;
  margin-bottom: 1.5em;
}
""".strip()


def _escape_xml(value: str) -> str:
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def _block_to_html(block: DocumentBlock) -> str:
    if block.kind == "title":
        return f'<h1 id="{_escape_xml(block.id)}">{_escape_xml(block.text or "")}</h1>'
    if block.kind == "heading":
        level = min(3, max(2, block.level if block.level is not None else 2))
        return (
            f'<h{level} id="{_escape_xml(block.id)}">'
            f"{_escape_xml(block.text or '')}</h{level}>"
        )
    if block.kind == "list_item":
        return f"<ul><li>{_escape_xml(block.text or '')}</li></ul>"
    if block.kind == "caption":
        return f'<p class="caption">{_escape_xml(block.text or "")}</p>'
    if block.kind in ("figure", "page_image"):
        if not block.image_path:
            return ""
        cls = "page-image" if block.kind == "page_image" else "figure"
        alt = _escape_xml(block.text or "figure")
        src = _escape_xml(Path(block.image_path).name)
        return (
            f'<div class="{cls}" id="{_escape_xml(block.id)}">'
            f'<img src="../images/{src}" alt="{alt}"/>'
            f'<p class="caption">{alt}</p></div>'
        )
    if block.kind in ("paragraph", "other"):
        if not block.text:
            return ""
        return f"<p>{_escape_xml(block.text)}</p>"
    return ""


def _content_xhtml(document: PaperDocument) -> str:
    body = "\n".join(html for b in document.blocks if (html := _block_to_html(b)))
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>{_escape_xml(document.meta.title)}</title>
  <link rel="stylesheet" type="text/css" href="../styles/ebook.css"/>
</head>
<body>
  <section epub:type="bodymatter">
    {body}
  </section>
</body>
</html>
"""


def _nav_xhtml(document: PaperDocument) -> str:
    toc = build_toc(document)
    items = "\n".join(
        f"<li>{'&nbsp;' * (max(0, entry.level - 1) * 2)}"
        f'<a href="{_escape_xml(entry.href)}">{_escape_xml(entry.label)}</a></li>'
        for entry in toc
    )
    if not items:
        items = f'<li><a href="content.xhtml">{_escape_xml(document.meta.title)}</a></li>'
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>Table of Contents</title>
  <link rel="stylesheet" type="text/css" href="../styles/ebook.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Contents</h1>
    <ol>
      {items}
    </ol>
  </nav>
</body>
</html>
"""


def _package_opf(document: PaperDocument, image_files: list[str]) -> str:
    manifest_images = "\n    ".join(
        f'<item id="img{index + 1}" href="images/{_escape_xml(file)}" media-type="image/png"/>'
        for index, file in enumerate(image_files)
    )
    modified = re.sub(r"\.\d{3}Z$", "Z", document.meta.created_at)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">kindle-papers-{_escape_xml(document.meta.source_file_name)}</dc:identifier>
    <dc:title>{_escape_xml(document.meta.title)}</dc:title>
    <dc:language>en</dc:language>
    <dc:creator>Kindle Native Papers</dc:creator>
    <meta property="dcterms:modified">{modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="xhtml/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="content" href="xhtml/content.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="styles/ebook.css" media-type="text/css"/>
    {manifest_images}
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="content"/>
  </spine>
</package>
"""


_CONTAINER_XML = """<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
"""


def build_epub(
    document: PaperDocument,
    figures_dir: str | Path,
    output_path: str | Path,
) -> None:
    figures_dir = Path(figures_dir)
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    image_names: list[str] = []
    image_bytes: dict[str, bytes] = {}
    for block in document.blocks:
        if not block.image_path:
            continue
        base = Path(block.image_path).name
        if base in image_bytes:
            continue
        abs_path = figures_dir / base
        if not abs_path.is_file():
            continue
        image_bytes[base] = abs_path.read_bytes()
        image_names.append(base)

    with zipfile.ZipFile(output_path, "w") as zf:
        # mimetype must be first and uncompressed per EPUB spec
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            _CONTAINER_XML,
            compress_type=zipfile.ZIP_DEFLATED,
        )
        for name, data in image_bytes.items():
            zf.writestr(
                f"OEBPS/images/{name}",
                data,
                compress_type=zipfile.ZIP_DEFLATED,
            )
        zf.writestr(
            "OEBPS/styles/ebook.css",
            _EBOOK_CSS,
            compress_type=zipfile.ZIP_DEFLATED,
        )
        zf.writestr(
            "OEBPS/xhtml/content.xhtml",
            _content_xhtml(document),
            compress_type=zipfile.ZIP_DEFLATED,
        )
        zf.writestr(
            "OEBPS/xhtml/nav.xhtml",
            _nav_xhtml(document),
            compress_type=zipfile.ZIP_DEFLATED,
        )
        zf.writestr(
            "OEBPS/content.opf",
            _package_opf(document, image_names),
            compress_type=zipfile.ZIP_DEFLATED,
        )
