import type { ErrorRequestHandler, RequestHandler } from "express";

import { env } from "../config/env.js";
import { HttpError } from "../utils/httpError.js";
import { sanitizePublicVoiceText } from "../utils/publicVoiceSanitizer.js";
import type { RequestWithId } from "./requestContext.js";

export const notFoundHandler: RequestHandler = (request, _response, next) => {
  next(new HttpError(404, `Route not found: ${request.method} ${request.path}`));
};

export const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
  const statusCode = error instanceof HttpError ? error.statusCode : 500;
  const requestId = (request as RequestWithId).requestId;
  const message = error instanceof HttpError
    ? sanitizePublicVoiceText(error.message, "The server could not complete this request.")
    : "The server could not complete this request.";

  if (statusCode >= 500) {
    console.error(`[${requestId}] ${request.method} ${request.path}`, error);
  }

  if (response.headersSent) {
    if (!response.writableEnded) {
      response.end();
    }
    return;
  }

  response.status(statusCode).json({
    message,
    requestId,
    ...(env.nodeEnv === "development" && error instanceof Error
      ? { stack: error.stack }
      : {}),
  });
};
