import type { SQSEvent } from "aws-lambda";
import { processJob } from "./jobs.js";

export const workerHandler = async (event: SQSEvent): Promise<void> => {
  for (const record of event.Records) {
    const body = JSON.parse(record.body) as { userId: string; jobId: string };
    await processJob(body.userId, body.jobId);
  }
};
