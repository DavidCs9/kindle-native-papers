#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertPdfBufferToEpub } from "@kindle-papers/converter";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const defaultPdf = "/Users/decs/Downloads/Naur.pdf";
const pdfPath = process.env.NAUR_PDF ?? defaultPdf;
const region = process.env.AWS_REGION ?? "us-east-2";
const accountHint = process.env.AWS_ACCOUNT_ID ?? "225989371926";
const bucket = process.env.SPIKE_BUCKET ?? `kindle-papers-spike-${accountHint}`;
const artifactsDir = path.join(root, "artifacts", "naur");
const pagesDir = path.join(root, "fixtures", "naur", "pages");

const ensureBucket = async (): Promise<void> => {
  const { S3Client, CreateBucketCommand, HeadBucketCommand } = await import("@aws-sdk/client-s3");
  const s3 = new S3Client({ region });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`Using existing bucket s3://${bucket}`);
  } catch {
    console.log(`Creating bucket s3://${bucket} in ${region}`);
    const input: { Bucket: string; CreateBucketConfiguration?: { LocationConstraint: string } } = {
      Bucket: bucket,
    };
    if (region !== "us-east-1") {
      input.CreateBucketConfiguration = { LocationConstraint: region };
    }
    await s3.send(new CreateBucketCommand(input));
  }
};

const exportPagesWithPython = async (): Promise<{ page: number; filePath: string }[]> => {
  await mkdir(pagesDir, { recursive: true });
  const script = `
import fitz, json, sys
pdf_path = sys.argv[1]
out_dir = sys.argv[2]
doc = fitz.open(pdf_path)
pages = []
for i, page in enumerate(doc, start=1):
    # Render at ~150 DPI for OCR crops / EPUB figures
    zoom = 150 / 72
    mat = fitz.Matrix(zoom, zoom)
    pix = page.get_pixmap(matrix=mat, alpha=False)
    out = f"{out_dir}/page-{i:02d}.png"
    pix.save(out)
    pages.append({"page": i, "filePath": out})
print(json.dumps(pages))
`;
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("python3", ["-c", script, pdfPath, pagesDir], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`Page export failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout.trim()) as { page: number; filePath: string }[];
};

const main = async (): Promise<void> => {
  console.log(`PDF: ${pdfPath}`);
  console.log(`Artifacts: ${artifactsDir}`);
  await mkdir(artifactsDir, { recursive: true });
  await ensureBucket();

  console.log("Exporting page PNGs…");
  const pageImages = await exportPagesWithPython();
  await writeFile(path.join(artifactsDir, "pages.json"), `${JSON.stringify(pageImages, null, 2)}\n`);

  const pdfBytes = await readFile(pdfPath);
  console.log(`Running Textract LAYOUT on s3://${bucket} …`);
  const result = await convertPdfBufferToEpub({
    pdfBytes,
    sourceFileName: path.basename(pdfPath),
    workDir: artifactsDir,
    bucket,
    region,
    s3Key: `spike/Naur.pdf`,
    pageImages,
  });

  console.log("Done.");
  console.log(`  IR:        ${result.irPath}`);
  console.log(`  Markdown:  ${result.markdownPath}`);
  console.log(`  EPUB:      ${result.epubPath}`);
  console.log(`  Textract:  ${result.textractPath}`);
  console.log(`  Title:     ${result.document.meta.title}`);
  console.log(`  Blocks:    ${result.document.blocks.length}`);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
