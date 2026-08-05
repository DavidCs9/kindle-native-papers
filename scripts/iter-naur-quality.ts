#!/usr/bin/env node
/**
 * Offline quality iteration: reuse cached Textract blocks (no Bedrock / no Textract spend).
 * Prints heuristic scorecard targeting the defects that sank the Opus judge.
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Block } from "@aws-sdk/client-textract";
import { convertPdfBufferToEpub } from "@kindle-papers/converter";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = path.join(root, "artifacts", "naur-cache");
const outDir = path.join(root, "artifacts", "naur-iter");

const scoreHeuristics = (md: string, blockCount: number) => {
  const hyphenSplits = [...md.matchAll(/\b([A-Za-z]{2,})-\s+([a-z]{2,})\b/g)].length;
  const lines = md.split(/\n/);
  const singleChar = lines.filter((ln) => /^[A-Za-z0-9:]$/.test(ln.trim())).length;
  const veryShort = lines.filter((ln) => {
    const t = ln.trim();
    return t.length > 0 && t.length <= 5 && !t.startsWith("#");
  }).length;
  const garbagePattern = lines.filter((ln) => /(?:\b[A-Za-z]\b[\s]*){4,}/.test(ln)).length;

  // Weighted penalty → 0–10-ish local proxy (not Opus). Tuned so baseline ~3, clean ~9.
  let score = 9.5;
  score -= Math.min(4, hyphenSplits * 0.02);
  score -= Math.min(3, singleChar * 0.12);
  score -= Math.min(2, veryShort * 0.04);
  score -= Math.min(2, garbagePattern * 0.5);
  if (blockCount < 40) score -= 1; // over-filtered
  score = Math.max(0, Math.min(10, Math.round(score * 10) / 10));

  return { score, hyphenSplits, singleChar, veryShort, garbagePattern, blockCount };
};

const main = async (): Promise<void> => {
  const blocks = JSON.parse(await readFile(path.join(cacheDir, "blocks.json"), "utf8")) as Block[];
  const pdfBytes = await readFile(path.join(cacheDir, "Naur.pdf"));
  await mkdir(outDir, { recursive: true });

  const result = await convertPdfBufferToEpub({
    pdfBytes,
    sourceFileName: "Naur.pdf",
    workDir: outDir,
    bucket: "unused",
    skipUpload: true,
    existingBlocks: blocks,
    // no pageImages → text-only EPUB like the S3 API path
  });

  const md = await readFile(result.markdownPath, "utf8");
  const heuristics = scoreHeuristics(md, result.document.blocks.length);
  const report = {
    ...heuristics,
    title: result.document.meta.title,
    epubPath: result.epubPath,
    markdownPath: result.markdownPath,
    sampleStart: md.slice(0, 1800),
    samplePage3ish: md.slice(4000, 5500),
  };
  await writeFile(path.join(outDir, "heuristics.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(heuristics, null, 2));
  console.log("\n--- start ---\n" + md.slice(0, 1500));
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
