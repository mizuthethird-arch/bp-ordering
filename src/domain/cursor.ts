export interface Cursor {
  placedAt: Date;
  id: string;
}

export function encodeCursor({ placedAt, id }: Cursor): string {
  return Buffer.from(`${placedAt.toISOString()}|${id}`).toString('base64url');
}

/** Returns null for anything encodeCursor did not write. */
export function decodeCursor(value: string): Cursor | null {
  const [instant = '', id = ''] = Buffer.from(value, 'base64url').toString().split('|');
  const placedAt = new Date(instant);
  return Number.isNaN(placedAt.getTime()) || id === '' ? null : { placedAt, id };
}
