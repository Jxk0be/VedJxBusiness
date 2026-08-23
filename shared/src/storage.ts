import { randomUUID } from 'node:crypto';
import { env } from './env.js';
import { logger } from './logger.js';

/**
 * Photo upload for the after-hours intake page.
 *
 * Written against Supabase's storage REST endpoints rather than pulling in
 * @supabase/supabase-js: this needs exactly two calls, and the SDK would be a
 * megabyte of dependency for them.
 *
 * The bucket is private. Nothing here ever returns a public URL — the owner
 * sees photos through a signed URL that expires, because these are pictures of
 * the inside of a customer's house and they should not be one guessed path
 * away from anyone on the internet.
 */

export const INTAKE_BUCKET = 'intake-photos';

/** Kept small deliberately: this is uploaded over cell signal from a basement. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_PHOTOS_PER_LEAD = 6;

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

export interface StoredPhoto {
  path: string;
  content_type: string;
  bytes: number;
  uploaded_at: string;
}

export class StorageNotConfiguredError extends Error {
  override readonly name = 'StorageNotConfiguredError';
}

/** Whether photo upload can work at all right now. */
export function storageConfigured(): boolean {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}

function config(): { url: string; key: string } {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new StorageNotConfiguredError(
      'Photo upload needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env ' +
        '(Supabase dashboard -> Project Settings -> API -> service_role key).',
    );
  }
  return { url: env.SUPABASE_URL.replace(/\/+$/, ''), key: env.SUPABASE_SERVICE_ROLE_KEY };
}

export function isAllowedImage(contentType: string | undefined): boolean {
  return Boolean(contentType && ALLOWED.has(contentType.toLowerCase().split(';')[0]!.trim()));
}

/**
 * Store one photo against a lead.
 *
 * The path is tenant-scoped and random: `<tenantId>/<leadId>/<uuid>.<ext>`.
 * Tenant first so a storage policy can be written against it later without
 * moving anything, and random last so knowing a lead id does not let you
 * enumerate its photos.
 */
export async function uploadIntakePhoto(
  tenantId: string,
  leadId: string,
  bytes: Buffer,
  contentType: string,
): Promise<StoredPhoto> {
  const { url, key } = config();

  if (bytes.length > MAX_PHOTO_BYTES) {
    throw new Error(`Photo is too large (${Math.round(bytes.length / 1024 / 1024)}MB).`);
  }
  if (!isAllowedImage(contentType)) {
    throw new Error(`Unsupported image type: ${contentType}`);
  }

  const ext = contentType.includes('png')
    ? 'png'
    : contentType.includes('webp')
      ? 'webp'
      : contentType.includes('heic') || contentType.includes('heif')
        ? 'heic'
        : 'jpg';
  const path = `${tenantId}/${leadId}/${randomUUID()}.${ext}`;

  const res = await fetch(`${url}/storage/v1/object/${INTAKE_BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': contentType,
      'cache-control': '3600',
    },
    body: new Uint8Array(bytes),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 404 && body.includes('Bucket not found')) {
      throw new Error(
        `The "${INTAKE_BUCKET}" storage bucket does not exist. Create it as a PRIVATE ` +
          'bucket in the Supabase dashboard under Storage.',
      );
    }
    throw new Error(`Photo upload failed: ${res.status} ${body}`);
  }

  logger.info({ tenantId, leadId, bytes: bytes.length }, 'intake photo stored');

  return {
    path,
    content_type: contentType,
    bytes: bytes.length,
    uploaded_at: new Date().toISOString(),
  };
}

/**
 * A link the owner can open, good for `expiresIn` seconds.
 *
 * Signed rather than public because the bucket holds photographs of the inside
 * of people's homes. A link that works forever is a link that ends up in a
 * forwarded email in two years.
 */
export async function signedPhotoUrl(path: string, expiresIn = 7 * 86_400): Promise<string | null> {
  try {
    const { url, key } = config();
    const res = await fetch(`${url}/storage/v1/object/sign/${INTAKE_BUCKET}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expiresIn }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { signedURL?: string; signedUrl?: string };
    const signed = data.signedURL ?? data.signedUrl;
    return signed ? `${url}/storage/v1${signed.startsWith('/') ? '' : '/'}${signed}` : null;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), path },
      'could not sign a photo url',
    );
    return null;
  }
}
