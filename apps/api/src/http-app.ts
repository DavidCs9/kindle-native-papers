import {
  BadRequestError,
  HttpStatusCodes,
  NotFoundError,
  Router,
  UnauthorizedError,
} from "@aws-lambda-powertools/event-handler/http";
import { cors } from "@aws-lambda-powertools/event-handler/http/middleware";
import { Logger } from "@aws-lambda-powertools/logger";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from "aws-lambda";
import {
  createEpubDownloadUrl,
  createUploadJob,
  getJobForUser,
  listJobsForUser,
  queueJob,
} from "./jobs.js";

const logger = new Logger({ serviceName: "kindle-papers-api" });
const app = new Router({ logger });

app.use(
  cors({
    origin: "*",
    allowHeaders: ["Authorization", "Content-Type"],
    maxAge: 86400,
  }),
);

type JwtAuthorizerContext = {
  readonly authorizer?: {
    readonly jwt?: {
      readonly claims?: Record<string, string | number | boolean | string[]>;
    };
  };
};

const userIdFromEvent = (event: unknown): string => {
  const proxy = event as APIGatewayProxyEventV2;
  const authorizer = (proxy.requestContext as APIGatewayProxyEventV2["requestContext"] &
    JwtAuthorizerContext).authorizer;
  const sub = authorizer?.jwt?.claims?.sub;
  if (typeof sub !== "string" || !sub) {
    throw new UnauthorizedError("Missing Cognito subject");
  }
  return sub;
};

app.use(async ({ reqCtx, next }) => {
  userIdFromEvent(reqCtx.event);
  await next();
});

app.get("/health", async () => ({ ok: true }));

app.get("/jobs", async ({ event }) => {
  const userId = userIdFromEvent(event);
  const jobs = await listJobsForUser(userId);
  return {
    jobs: jobs.map((job) => ({
      jobId: job.jobId,
      status: job.status,
      sourceFileName: job.sourceFileName,
      title: job.title ?? null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      errorMessage: job.errorMessage ?? null,
      hasEpub: Boolean(job.hasEpub),
    })),
  };
});

app.post("/jobs", async ({ req, event }) => {
  const userId = userIdFromEvent(event);
  const payload = (await req.json().catch(() => ({}))) as {
    fileName?: string;
    contentType?: string;
  };
  const fileName = payload.fileName?.trim() || "paper.pdf";
  if (!fileName.toLowerCase().endsWith(".pdf")) {
    throw new BadRequestError("Only PDF uploads are supported.");
  }
  const created = await createUploadJob(
    userId,
    fileName,
    payload.contentType ?? "application/pdf",
  );
  return {
    statusCode: HttpStatusCodes.CREATED,
    body: {
      jobId: created.jobId,
      uploadUrl: created.uploadUrl,
      uploadKey: created.uploadKey,
    },
  };
});

app.post("/jobs/:jobId/start", async ({ params, event }) => {
  const userId = userIdFromEvent(event);
  const job = await getJobForUser(userId, params.jobId);
  if (!job) throw new NotFoundError("Job not found");
  if (job.status !== "awaiting_upload" && job.status !== "failed") {
    return {
      statusCode: HttpStatusCodes.CONFLICT,
      body: { error: `Job cannot start from status ${job.status}` },
    };
  }
  await queueJob(userId, params.jobId);
  return {
    statusCode: HttpStatusCodes.ACCEPTED,
    body: { jobId: params.jobId, status: "queued" },
  };
});

app.get("/jobs/:jobId", async ({ params, event }) => {
  const userId = userIdFromEvent(event);
  const job = await getJobForUser(userId, params.jobId);
  if (!job) throw new NotFoundError("Job not found");
  return {
    jobId: job.jobId,
    status: job.status,
    sourceFileName: job.sourceFileName,
    title: job.title ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    errorMessage: job.errorMessage ?? null,
    hasEpub: Boolean(job.epubKey),
  };
});

app.get("/jobs/:jobId/download", async ({ params, event }) => {
  const userId = userIdFromEvent(event);
  const job = await getJobForUser(userId, params.jobId);
  if (!job) throw new NotFoundError("Job not found");
  if (job.status !== "succeeded" || !job.epubKey) {
    return {
      statusCode: HttpStatusCodes.CONFLICT,
      body: { error: "EPUB not ready" },
    };
  }
  const downloadUrl = await createEpubDownloadUrl(job.epubKey);
  return {
    downloadUrl,
    fileName: job.sourceFileName.replace(/\.pdf$/i, ".epub"),
  };
});

export const apiHandler = async (
  event: unknown,
  context: Context,
): Promise<APIGatewayProxyStructuredResultV2> =>
  app.resolve(event as APIGatewayProxyEventV2, context);
