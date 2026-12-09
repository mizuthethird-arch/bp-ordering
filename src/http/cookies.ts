import type { Request } from 'express';
import type { ActorNames } from '../application/order-moves.service.js';

export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [cookieName, ...value] = part.trim().split('=');
    if (cookieName === name) return value.join('=');
  }
  return undefined;
}

function claim(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value.slice(0, 80) : null;
}

/**
 * The staff and device names of a staff token that requireStaff already verified, kept as snapshots on
 * order_events so the timeline never calls identity.
 */
export function actorNames(req: Request, staffCookie: string): ActorNames {
  const payload = readCookie(req, staffCookie)?.split('.')[1];
  try {
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
    return { staffName: claim(claims, 'name'), deviceName: claim(claims, 'device_name') };
  } catch {
    return { staffName: null, deviceName: null };
  }
}
