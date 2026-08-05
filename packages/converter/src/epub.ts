import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { buildToc } from "./markdown.js";
import type { DocumentBlock, PaperDocument } from "./types.js";

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const ebookCss = `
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
`.trim();

const blockToHtml = (block: DocumentBlock): string => {
  switch (block.kind) {
    case "title":
      return `<h1 id="${escapeXml(block.id)}">${escapeXml(block.text ?? "")}</h1>`;
    case "heading": {
      const level = Math.min(3, Math.max(2, block.level ?? 2));
      return `<h${level} id="${escapeXml(block.id)}">${escapeXml(block.text ?? "")}</h${level}>`;
    }
    case "list_item":
      return `<ul><li>${escapeXml(block.text ?? "")}</li></ul>`;
    case "caption":
      return `<p class="caption">${escapeXml(block.text ?? "")}</p>`;
    case "figure":
    case "page_image": {
      if (!block.imagePath) return "";
      const cls = block.kind === "page_image" ? "page-image" : "figure";
      const alt = escapeXml(block.text ?? "figure");
      const src = escapeXml(path.posix.basename(block.imagePath));
      return `<div class="${cls}" id="${escapeXml(block.id)}"><img src="../images/${src}" alt="${alt}"/><p class="caption">${alt}</p></div>`;
    }
    case "paragraph":
    case "other":
      if (!block.text) return "";
      return `<p>${escapeXml(block.text)}</p>`;
    default:
      return "";
  }
};

const contentXhtml = (document: PaperDocument): string => {
  const body = document.blocks.map(blockToHtml).filter(Boolean).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en" xml:lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(document.meta.title)}</title>
  <link rel="stylesheet" type="text/css" href="../styles/ebook.css"/>
</head>
<body>
  <section epub:type="bodymatter">
    <p class="meta">Source: ${escapeXml(document.meta.sourceFileName)} · ${document.meta.pageCount} pages · Textract</p>
    ${body}
  </section>
</body>
</html>
`;
};

const navXhtml = (document: PaperDocument): string => {
  const toc = buildToc(document);
  const items = toc
    .map((entry) => {
      const pad = "&nbsp;".repeat(Math.max(0, entry.level - 1) * 2);
      return `<li>${pad}<a href="${escapeXml(entry.href)}">${escapeXml(entry.label)}</a></li>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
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
      ${items || `<li><a href="content.xhtml">${escapeXml(document.meta.title)}</a></li>`}
    </ol>
  </nav>
</body>
</html>
`;
};

const packageOpf = (document: PaperDocument, imageFiles: readonly string[]): string => {
  const manifestImages = imageFiles
    .map(
      (file, index) =>
        `<item id="img${index + 1}" href="images/${escapeXml(file)}" media-type="image/png"/>`,
    )
    .join("\n    ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">kindle-papers-${escapeXml(document.meta.sourceFileName)}</dc:identifier>
    <dc:title>${escapeXml(document.meta.title)}</dc:title>
    <dc:language>en</dc:language>
    <dc:creator>Kindle Native Papers</dc:creator>
    <meta property="dcterms:modified">${document.meta.createdAt.replace(/\.\d{3}Z$/, "Z")}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="xhtml/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="content" href="xhtml/content.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="styles/ebook.css" media-type="text/css"/>
    ${manifestImages}
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="content"/>
  </spine>
</package>
`;
};

export const buildEpub = async (
  document: PaperDocument,
  figuresDir: string,
  outputPath: string,
): Promise<void> => {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.folder("META-INF")?.file(
    "container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`,
  );

  const imageNames: string[] = [];
  const oebps = zip.folder("OEBPS");
  const images = oebps?.folder("images");
  const styles = oebps?.folder("styles");
  const xhtml = oebps?.folder("xhtml");

  for (const block of document.blocks) {
    if (!block.imagePath) continue;
    const base = path.posix.basename(block.imagePath);
    if (imageNames.includes(base)) continue;
    const abs = path.join(figuresDir, base);
    const bytes = await readFile(abs);
    images?.file(base, bytes);
    imageNames.push(base);
  }

  styles?.file("ebook.css", ebookCss);
  xhtml?.file("content.xhtml", contentXhtml(document));
  xhtml?.file("nav.xhtml", navXhtml(document));
  oebps?.file("content.opf", packageOpf(document, imageNames));

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, buffer);
};
