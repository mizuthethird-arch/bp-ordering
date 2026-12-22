import type { Request, RequestHandler, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { retryOnDeadlock } from '../src/http/deadlock.js';

const deadlock = Object.assign(new Error('Deadlock found'), { errno: 1213 });

/** Runs a handler that fails with each error in turn, then succeeds. */
function run(errors: unknown[]) {
  const answered = vi.fn();
  const next = vi.fn();
  const handler = vi.fn<RequestHandler>((_req, _res, done) => {
    if (errors.length > 0) done(errors.shift());
    else answered();
  });
  void retryOnDeadlock(handler)({} as Request, {} as Response, next);
  return { answered, next, handler };
}

describe('retryOnDeadlock', () => {
  it('runs the handler again after a deadlock', () => {
    const { answered, next, handler } = run([deadlock, deadlock]);
    expect(handler).toHaveBeenCalledTimes(3);
    expect(answered).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  it('gives up after five attempts', () => {
    const { answered, next, handler } = run(Array.from({ length: 6 }, () => deadlock));
    expect(handler).toHaveBeenCalledTimes(5);
    expect(answered).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(deadlock);
  });

  it.each([new Error('other'), null, 'text', { errno: 1062 }])('passes any other error on: %s', (error) => {
    const { next, handler } = run([error]);
    expect(handler).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(error);
  });
});
