#!/usr/bin/env node
/**
 * Offline quality iteration for Naur + MapReduce using cached Textract blocks.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Block } from "@aws-sdk/client-textract";
import { convertPdfBufferToEpub } from "@kindle-papers/converter";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const scoreHeuristics = (md: string, blockCount: number) => {
  const hyphenSplits = [...md.matchAll(/\b([A-Za-z]{2,})-\s+([a-z]{2,})\b/g)].length;
  const lines = md.split(/\n/);
  const singleChar = lines.filter((ln) => /^[A-Za-z0-9:]$/.test(ln.trim())).length;
  const titleDup = (md.match(/^# /gm) ?? []).length > 1 && md.includes(md.split("\n")[0] ?? "___");
  const metaLeak = /Source:.*Pages:.*Engine:/s.test(md.slice(0, 400));
  let score = 9.6;
  score -= Math.min(4, hyphenSplits * 0.02);
  score -= Math.min(3, singleChar * 0.12);
  if (titleDup) score -= 0.4;
  if (metaLeak) score -= 0.3;
  if (blockCount < 40) score -= 1;
  score = Math.max(0, Math.min(10, Math.round(score * 10) / 10));
  return { score, hyphenSplits, singleChar, titleDup, metaLeak, blockCount };
};

const runOne = async (name: string, pdfName: string): Promise<void> => {
  const cacheDir = path.join(root, "artifacts", `${name}-cache`);
  const outDir = path.join(root, "artifacts", `${name}-iter`);
  const blocks = JSON.parse(await readFile(path.join(cacheDir, "blocks.json"), "utf8")) as Block[];
  const pdfBytes = await readFile(path.join(cacheDir, pdfName));
  await mkdir(outDir, { recursive: true });
  const result = await convertPdfBufferToEpub({
    pdfBytes,
    sourceFileName: pdfName,
    workDir: outDir,
    bucket: "unused",
    skipUpload: true,
    existingBlocks: blocks,
  });
  const md = await readFile(result.markdownPath, "utf8");
  const heuristics = scoreHeuristics(md, result.document.blocks.length);
  const firstBlocks = result.document.blocks.slice(0, 12).map((b) => ({
    kind: b.kind,
    page: b.page,
    text: (b.text ?? "").slice(0, 90),
  }));
  await writeFile(
    path.join(outDir, "heuristics.json"),
    `${JSON.stringify({ ...heuristics, title: result.document.meta.title, firstBlocks, start: md.slice(0, 1200) }, null, 2)}\n`,
  );
  console.log(`\n=== ${name} ===`);
  console.log(JSON.stringify(heuristics, null, 2));
  console.log(firstBlocks.map((b) => `p${b.page} ${b.kind}: ${b.text}`).join("\n"));
};

const main = async (): Promise<void> => {
  await runOne("naur", "Naur.pdf");
  await runOne("mapreduce", "mapreduce-osdi04.pdf");
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
