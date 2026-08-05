import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Block } from "@aws-sdk/client-textract";
import { cleanupDocument } from "./cleanup.js";
import { buildEpub } from "./epub.js";
import { enrichFigures, writeJson } from "./figures.js";
import { textractBlocksToDocument } from "./ir.js";
import { documentToMarkdown } from "./markdown.js";
import {
  createTextractClient,
  startLayoutAnalysis,
  waitForAnalysis,
} from "./textract.js";
import type { PaperDocument } from "./types.js";

export interface ConvertResult {
  readonly document: PaperDocument;
  readonly epubPath: string;
  readonly markdownPath: string;
  readonly irPath: string;
  readonly textractPath: string;
  readonly figuresDir: string;
}

export interface ConvertOptions {
  readonly pdfBytes: Buffer;
  readonly sourceFileName: string;
  readonly workDir: string;
  readonly bucket: string;
  readonly s3Key?: string;
  readonly region?: string;
  /** When true, skip PutObject and analyze the existing s3Key. */
  readonly skipUpload?: boolean;
  /** Optional pre-rendered page PNGs (1-indexed page numbers). */
  readonly pageImages?: readonly { readonly page: number; readonly filePath: string }[];
  /** Skip Textract and reuse blocks (for local iteration). */
  readonly existingBlocks?: readonly Block[];
}

const uploadPdf = async (
  region: string,
  bucket: string,
  key: string,
  pdfBytes: Buffer,
): Promise<void> => {
  const s3 = new S3Client({ region });
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: pdfBytes,
      ContentType: "application/pdf",
    }),
  );
};

export const convertPdfBufferToEpub = async (opts: ConvertOptions): Promise<ConvertResult> => {
  const region = opts.region ?? process.env.AWS_REGION ?? "us-east-2";
  const workDir = opts.workDir;
  await mkdir(workDir, { recursive: true });
  const textractPath = path.join(workDir, "textract", "blocks.json");
  const irPath = path.join(workDir, "document.json");
  const markdownPath = path.join(workDir, "document.md");
  const figuresDir = path.join(workDir, "figures");
  const epubPath = path.join(workDir, `${opts.sourceFileName.replace(/\.pdf$/i, "")}.epub`);

  let blocks = opts.existingBlocks;
  if (!blocks) {
    const key = opts.s3Key ?? `uploads/${Date.now()}-${opts.sourceFileName}`;
    if (!opts.skipUpload) {
      await uploadPdf(region, opts.bucket, key, opts.pdfBytes);
    }
    const client = createTextractClient(region);
    const jobId = await startLayoutAnalysis(client, opts.bucket, key);
    await writeJson(path.join(workDir, "textract", "job.json"), { jobId, bucket: opts.bucket, key });
    blocks = await waitForAnalysis(client, jobId);
  }

  await writeJson(textractPath, blocks);
  let document = textractBlocksToDocument({
    blocks,
    sourceFileName: opts.sourceFileName,
  });
  document = cleanupDocument(document);
  document = await enrichFigures(document, opts.pageImages ?? [], figuresDir);
  await writeJson(irPath, document);
  await writeFile(markdownPath, documentToMarkdown(document), "utf8");
  await buildEpub(document, figuresDir, epubPath);

  return { document, epubPath, markdownPath, irPath, textractPath, figuresDir };
};

/** Helper for Lambda: write into a fresh temp directory. */
export const convertInTempDir = async (
  opts: Omit<ConvertOptions, "workDir">,
): Promise<ConvertResult> => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "kindle-papers-"));
  return convertPdfBufferToEpub({ ...opts, workDir });
};
