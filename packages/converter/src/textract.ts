import {
  GetDocumentAnalysisCommand,
  StartDocumentAnalysisCommand,
  TextractClient,
  type Block,
} from "@aws-sdk/client-textract";

export type TextractJobStatus = "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "PARTIAL_SUCCESS";

export class ConverterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConverterError";
  }
}

export const createTextractClient = (region = process.env.AWS_REGION ?? "us-east-2"): TextractClient =>
  new TextractClient({ region });

export const startLayoutAnalysis = async (
  client: TextractClient,
  bucket: string,
  key: string,
): Promise<string> => {
  const result = await client.send(
    new StartDocumentAnalysisCommand({
      DocumentLocation: { S3Object: { Bucket: bucket, Name: key } },
      FeatureTypes: ["LAYOUT", "TABLES"],
    }),
  );
  if (!result.JobId) throw new ConverterError("Textract did not return a JobId.");
  return result.JobId;
};

export const getAnalysisStatus = async (
  client: TextractClient,
  jobId: string,
): Promise<{ readonly status: TextractJobStatus; readonly statusMessage?: string }> => {
  const result = await client.send(new GetDocumentAnalysisCommand({ JobId: jobId, MaxResults: 1 }));
  return {
    status: (result.JobStatus ?? "FAILED") as TextractJobStatus,
    statusMessage: result.StatusMessage,
  };
};

export const collectAnalysisBlocks = async (
  client: TextractClient,
  jobId: string,
): Promise<readonly Block[]> => {
  const blocks: Block[] = [];
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new GetDocumentAnalysisCommand({
        JobId: jobId,
        MaxResults: 1000,
        NextToken: nextToken,
      }),
    );
    blocks.push(...(page.Blocks ?? []));
    nextToken = page.NextToken;
  } while (nextToken);
  return blocks;
};

export const waitForAnalysis = async (
  client: TextractClient,
  jobId: string,
  opts: { readonly pollMs?: number; readonly timeoutMs?: number } = {},
): Promise<readonly Block[]> => {
  const pollMs = opts.pollMs ?? 3000;
  const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
  const started = Date.now();
  for (;;) {
    const { status, statusMessage } = await getAnalysisStatus(client, jobId);
    if (status === "SUCCEEDED" || status === "PARTIAL_SUCCESS") {
      return collectAnalysisBlocks(client, jobId);
    }
    if (status === "FAILED") {
      throw new ConverterError(`Textract job failed: ${statusMessage ?? "unknown"}`);
    }
    if (Date.now() - started > timeoutMs) {
      throw new ConverterError(`Textract job timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};
