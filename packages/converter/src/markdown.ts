import type { PaperDocument, TocEntry } from "./types.js";

const escapeMd = (text: string): string => text.replace(/\r\n/g, "\n");

export const documentToMarkdown = (document: PaperDocument): string => {
  const lines: string[] = [];
  let emittedTitle = false;

  for (const block of document.blocks) {
    switch (block.kind) {
      case "title": {
        if (emittedTitle) break;
        emittedTitle = true;
        lines.push(`# ${escapeMd(block.text ?? document.meta.title)}`, "");
        break;
      }
      case "heading": {
        const level = Math.min(6, Math.max(2, block.level ?? 2));
        lines.push(`${"#".repeat(level)} ${escapeMd(block.text ?? "")}`, "");
        break;
      }
      case "list_item":
        lines.push(`- ${escapeMd(block.text ?? "")}`, "");
        break;
      case "caption":
        lines.push(`*${escapeMd(block.text ?? "")}*`, "");
        break;
      case "figure":
      case "page_image":
        if (block.imagePath) {
          lines.push(`![${escapeMd(block.text ?? "figure")}](${block.imagePath})`, "");
        }
        break;
      case "paragraph":
      case "other":
        if (block.text) lines.push(escapeMd(block.text), "");
        break;
      default:
        break;
    }
  }

  if (!emittedTitle) {
    lines.unshift(`# ${escapeMd(document.meta.title)}`, "");
  }

  return `${lines.join("\n").trim()}\n`;
};

export const buildToc = (document: PaperDocument): readonly TocEntry[] => {
  const entries: TocEntry[] = [];
  for (const block of document.blocks) {
    if (block.kind !== "title" && block.kind !== "heading") continue;
    if (!block.text) continue;
    const level = block.kind === "title" ? 1 : Math.min(3, block.level ?? 2);
    entries.push({
      id: block.id,
      label: block.text,
      href: `content.xhtml#${block.id}`,
      level,
    });
  }
  return entries;
};
