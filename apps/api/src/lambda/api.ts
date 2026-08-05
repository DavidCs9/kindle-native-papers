import type { APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { apiHandler } from "../http-app.js";

export const handler = (
  event: unknown,
  context: Context,
): Promise<APIGatewayProxyStructuredResultV2> => apiHandler(event, context);
