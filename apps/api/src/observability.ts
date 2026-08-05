import { Logger } from "@aws-lambda-powertools/logger";
import { Tracer } from "@aws-lambda-powertools/tracer";

export const serviceName = process.env.POWERTOOLS_SERVICE_NAME ?? "kindle-papers";

export const logger = new Logger({ serviceName });
export const tracer = new Tracer({ serviceName });
