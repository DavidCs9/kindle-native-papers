import { copyFile, mkdir, readFile } from "node:fs/promises";
import { convertPdfBufferToEpub } from "@kindle-papers/converter";

const main = async (): Promise<void> => {
  const pdfBytes = await readFile("artifacts/mapreduce-cache/mapreduce-osdi04.pdf");
  const result = await convertPdfBufferToEpub({
    pdfBytes,
    sourceFileName: "mapreduce-osdi04.pdf",
    workDir: "artifacts/mapreduce-textract-run",
    bucket: process.env.SPIKE_BUCKET ?? "kindle-papers-spike-225989371926",
    region: "us-east-2",
    s3Key: "spike/mapreduce-osdi04.pdf",
    skipPageRender: true,
  });
  await mkdir("artifacts/mapreduce-cache", { recursive: true });
  await copyFile(result.textractPath, "artifacts/mapreduce-cache/blocks.json");
  console.log("cached", result.textractPath);
  console.log("title", result.document.meta.title, "blocks", result.document.blocks.length);
  console.log(
    "p1 order",
    result.document.blocks
      .filter((b) => b.page === 1)
      .slice(0, 10)
      .map((b) => `${b.kind}:${(b.text ?? "").slice(0, 60)}`),
  );
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
