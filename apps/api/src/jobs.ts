import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { convertPdfBufferToEpub } from "@kindle-papers/converter";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { tracer } from "./observability.js";

export type JobStatus =
  | "awaiting_upload"
  | "queued"
  | "processing"
  | "succeeded"
  | "failed";

export interface JobRecord {
  readonly pk: string;
  readonly sk: string;
  readonly jobId: string;
  readonly userId: string;
  readonly status: JobStatus;
  readonly sourceFileName: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly uploadKey: string;
  readonly title?: string;
  readonly epubKey?: string;
  readonly irKey?: string;
  readonly markdownKey?: string;
  readonly errorMessage?: string;
}

export interface JobSummary {
  readonly jobId: string;
  readonly status: JobStatus;
  readonly sourceFileName: string;
  readonly title?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly errorMessage?: string;
  readonly hasEpub?: boolean;
}

const region = process.env.AWS_REGION ?? "us-east-2";
const tableName = process.env.JOBS_TABLE_NAME ?? "";
const bucketName = process.env.DATA_BUCKET_NAME ?? "";
const queueUrl = process.env.JOBS_QUEUE_URL ?? "";
const historyLimit = Number(process.env.HISTORY_LIMIT ?? "20");

const ddb = DynamoDBDocumentClient.from(
  tracer.captureAWSv3Client(new DynamoDBClient({ region })),
);
const s3 = tracer.captureAWSv3Client(new S3Client({ region }));
const sqs = tracer.captureAWSv3Client(new SQSClient({ region }));

export const jobKeys = (userId: string, jobId: string) => ({
  pk: `USER#${userId}`,
  sk: `JOB#${jobId}`,
});

const toSummary = (job: JobRecord): JobSummary => ({
  jobId: job.jobId,
  status: job.status,
  sourceFileName: job.sourceFileName,
  title: job.title,
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
  errorMessage: job.errorMessage,
  hasEpub: Boolean(job.epubKey),
});

export const listJobsForUser = async (userId: string): Promise<JobSummary[]> => {
  const result = await ddb.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `USER#${userId}`,
        ":prefix": "JOB#",
      },
    }),
  );
  return ((result.Items ?? []) as JobRecord[])
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, historyLimit)
    .map(toSummary);
};

export const getJobForUser = async (
  userId: string,
  jobId: string,
): Promise<JobRecord | undefined> => {
  const result = await ddb.send(
    new GetCommand({ TableName: tableName, Key: jobKeys(userId, jobId) }),
  );
  return result.Item as JobRecord | undefined;
};

export const createUploadJob = async (
  userId: string,
  fileName: string,
  contentType = "application/pdf",
): Promise<{ jobId: string; uploadUrl: string; uploadKey: string }> => {
  const jobId = randomUUID();
  const createdAt = new Date().toISOString();
  const uploadKey = `users/${userId}/uploads/${jobId}/${fileName}`;
  const record: JobRecord = {
    ...jobKeys(userId, jobId),
    jobId,
    userId,
    status: "awaiting_upload",
    sourceFileName: fileName,
    createdAt,
    updatedAt: createdAt,
    uploadKey,
  };
  await ddb.send(new PutCommand({ TableName: tableName, Item: record }));
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: bucketName,
      Key: uploadKey,
      ContentType: contentType,
    }),
    { expiresIn: 60 * 15 },
  );
  return { jobId, uploadUrl, uploadKey };
};

export const queueJob = async (userId: string, jobId: string): Promise<void> => {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: jobKeys(userId, jobId),
      UpdateExpression: "SET #status = :status, updatedAt = :updatedAt REMOVE errorMessage",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":status": "queued",
        ":updatedAt": new Date().toISOString(),
      },
    }),
  );
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify({ userId, jobId }),
    }),
  );
};

export const createEpubDownloadUrl = async (
  epubKey: string,
): Promise<string> =>
  getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: bucketName, Key: epubKey }),
    { expiresIn: 60 * 15 },
  );

const streamToBuffer = async (body: unknown): Promise<Buffer> => {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  const maybe = body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof maybe.transformToByteArray === "function") {
    return Buffer.from(await maybe.transformToByteArray());
  }
  throw new Error("Unsupported S3 body type");
};

export const processJob = async (userId: string, jobId: string): Promise<void> => {
  const key = jobKeys(userId, jobId);
  const existing = await ddb.send(new GetCommand({ TableName: tableName, Key: key }));
  if (!existing.Item) throw new Error(`Job ${jobId} not found`);
  const job = existing.Item as JobRecord;

  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: key,
      UpdateExpression: "SET #status = :status, updatedAt = :updatedAt",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":status": "processing",
        ":updatedAt": new Date().toISOString(),
      },
    }),
  );

  const workDir = path.join(os.tmpdir(), `job-${jobId}`);
  await mkdir(workDir, { recursive: true });
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucketName, Key: job.uploadKey }));
    const pdfBytes = await streamToBuffer(obj.Body);
    const converted = await convertPdfBufferToEpub({
      pdfBytes,
      sourceFileName: job.sourceFileName,
      workDir,
      bucket: bucketName,
      region,
      s3Key: job.uploadKey,
      skipUpload: true,
      pageImages: [],
    });

    const base = `users/${userId}/outputs/${jobId}`;
    const epubKey = `${base}/${path.basename(converted.epubPath)}`;
    const irKey = `${base}/document.json`;
    const markdownKey = `${base}/document.md`;

    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: epubKey,
        Body: await readFile(converted.epubPath),
        ContentType: "application/epub+zip",
      }),
    );
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: irKey,
        Body: await readFile(converted.irPath),
        ContentType: "application/json",
      }),
    );
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: markdownKey,
        Body: await readFile(converted.markdownPath),
        ContentType: "text/markdown; charset=utf-8",
      }),
    );

    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key,
        UpdateExpression:
          "SET #status = :status, updatedAt = :updatedAt, title = :title, epubKey = :epubKey, irKey = :irKey, markdownKey = :markdownKey REMOVE errorMessage",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": "succeeded",
          ":updatedAt": new Date().toISOString(),
          ":title": converted.document.meta.title,
          ":epubKey": epubKey,
          ":irKey": irKey,
          ":markdownKey": markdownKey,
        },
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Conversion failed";
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key,
        UpdateExpression:
          "SET #status = :status, updatedAt = :updatedAt, errorMessage = :errorMessage",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":status": "failed",
          ":updatedAt": new Date().toISOString(),
          ":errorMessage": message.slice(0, 1000),
        },
      }),
    );
    throw error;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
};
