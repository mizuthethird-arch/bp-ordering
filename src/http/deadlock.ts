import type { Request, RequestHandler, Response } from 'express';

const MYSQL_DEADLOCK = 1213;
const ATTEMPTS = 5;

function isDeadlock(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { errno?: unknown }).errno === MYSQL_DEADLOCK;
}

/**
 * Runs a transactional handler again when MySQL picked it as the victim of a deadlock, up to 5 times.
 * The failed transaction was rolled back and nothing was answered, so running it again is safe.
 */
export function retryOnDeadlock(handler: RequestHandler): RequestHandler {
  const run = (req: Request, res: Response, next: (error?: unknown) => void, left: number): void => {
    void handler(req, res, (error?: unknown) => {
      if (isDeadlock(error) && left > 1) run(req, res, next, left - 1);
      else next(error);
    });
  };
  return (req, res, next) => {
    run(req, res, next, ATTEMPTS);
  };
}
