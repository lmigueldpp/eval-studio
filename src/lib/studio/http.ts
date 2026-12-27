import { NextResponse } from 'next/server';
import { ZodError } from 'zod';

export class StudioHttpError extends Error {
  readonly status: number;
  readonly details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'StudioHttpError';
    this.status = status;
    this.details = details;
  }
}

export function jsonOk<T>(data: T, status = 200): NextResponse {
  return NextResponse.json(data, { status });
}

function jsonError(status: number, error: string, details?: unknown): NextResponse {
  return NextResponse.json(details !== undefined ? { error, details } : { error }, { status });
}

export function handleRouteError(err: unknown): NextResponse {
  if (err instanceof StudioHttpError) {
    return jsonError(err.status, err.message, err.details);
  }
  if (err instanceof ZodError) {
    return jsonError(400, 'Validation failed', err.issues);
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  return jsonError(500, message);
}

export function parsePositiveIntParam(raw: string | null | undefined, label: string): number {
  const trimmed = raw?.trim() ?? '';
  if (!/^\d+$/.test(trimmed)) {
    throw new StudioHttpError(400, `Invalid ${label}: expected a positive integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new StudioHttpError(400, `Invalid ${label}: expected a positive integer`);
  }
  return parsed;
}

export async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new StudioHttpError(400, 'Invalid JSON request body');
  }
}
