import middy from "@middy/core";
import { injectLambdaContext } from "@aws-lambda-powertools/logger/middleware";
import { captureLambdaHandler } from "@aws-lambda-powertools/tracer/middleware";
import type { Context, SQSEvent } from "aws-lambda";
import { logger, tracer } from "../observability.js";
import { processJob } from "../jobs.js";

const base = async (event: SQSEvent, _context: Context): Promise<void> => {
  for (const record of event.Records) {
    const body = JSON.parse(record.body) as { userId: string; jobId: string };
    logger.appendKeys({ jobId: body.jobId, userId: body.userId });
    tracer.putAnnotation("jobId", body.jobId);
    logger.info("Processing conversion job");
    try {
      await processJob(body.userId, body.jobId);
      logger.info("Conversion job succeeded");
    } catch (error) {
      logger.error("Conversion job failed", { error });
      throw error;
    } finally {
      logger.removeKeys(["jobId", "userId"]);
    }
  }
};

export const handler = middy(base)
  .use(captureLambdaHandler(tracer))
  .use(injectLambdaContext(logger, { clearState: true }));
