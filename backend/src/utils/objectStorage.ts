import fs from 'fs';
import { AwsClient } from 'aws4fetch';
import { logger } from './logger';

/* ── Private file storage (Cloudflare R2) ──
 *
 * Challenge files and writeup PDFs live in a private bucket rather than on the
 * server's disk. Nothing in the bucket is public: a file is reached only
 * through a link this server signs, after it has checked who is asking.
 *
 * With no R2_* variables set, everything stays on the local disk. That is what
 * local development uses, and it means a deploy without keys changes nothing.
 *
 * Settings are read on first use, not at import, because index.ts calls
 * dotenv.config() after its imports have already run.
 */

const REQUIRED = ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'] as const;

/** The bucket is shared with the Academy, so each app keeps to its own folder. */
const KEY_PREFIX = 'platform/';

interface Storage {
  client: AwsClient;
  base: string;
}

let storage: Storage | null | undefined;

function getStorage(): Storage | null {
  if (storage !== undefined) return storage;

  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length) {
    // All unset is a choice; some unset is a mistake worth shouting about.
    if (missing.length < REQUIRED.length) logger.error('storage.incomplete_config', { missing });
    return (storage = null);
  }

  storage = {
    client: new AwsClient({
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      service: 's3',
      region: 'auto',
      retries: 3,
    }),
    base: `${process.env.R2_ENDPOINT!.replace(/\/+$/, '')}/${process.env.R2_BUCKET}`,
  };
  return storage;
}

export const objectStorageEnabled = (): boolean => getStorage() !== null;

function requireStorage(): Storage {
  const current = getStorage();
  if (!current) throw new Error('Object storage is not configured');
  return current;
}

const objectUrl = (base: string, filename: string): string =>
  `${base}/${KEY_PREFIX}${encodeURIComponent(filename)}`;

/**
 * Always a download, never something a browser renders. The header is stored
 * with the object, so it holds however the file is reached.
 */
function attachmentHeader(name: string): string {
  const ascii = name.replace(/[^A-Za-z0-9._-]+/g, '_') || 'file';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Uploads a file from disk without loading it into memory. Returns its MD5 as R2 reports it. */
export async function putObject(filename: string, localPath: string, downloadName: string): Promise<string> {
  const { client, base } = requireStorage();
  const res = await client.fetch(objectUrl(base, filename), {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': attachmentHeader(downloadName),
    },
    body: await fs.openAsBlob(localPath),
  });
  const detail = await res.text();
  if (!res.ok) throw new Error(`Storage refused the upload (${res.status}): ${detail.slice(0, 200)}`);
  return readEtag(res);
}

/** Size and MD5 of a stored file, or null when there is none by that name. */
export async function headObject(filename: string): Promise<{ size: number; md5: string } | null> {
  const { client, base } = requireStorage();
  const res = await client.fetch(objectUrl(base, filename), { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Storage lookup failed (${res.status})`);
  return { size: Number(res.headers.get('content-length')), md5: readEtag(res) };
}

export async function deleteObject(filename: string): Promise<void> {
  const { client, base } = requireStorage();
  const res = await client.fetch(objectUrl(base, filename), { method: 'DELETE' });
  await res.text();
  if (!res.ok && res.status !== 404) throw new Error(`Storage delete failed (${res.status})`);
}

/** A link that downloads one file and stops working after `expiresInSeconds`. */
export async function signedDownloadUrl(filename: string, expiresInSeconds: number): Promise<string> {
  const { client, base } = requireStorage();
  const url = `${objectUrl(base, filename)}?X-Amz-Expires=${expiresInSeconds}`;
  const signed = await client.sign(url, { method: 'GET', aws: { signQuery: true } });
  return signed.url;
}

/** For a file sent in one request, which all of ours are, the ETag is its MD5. */
const readEtag = (res: Response): string => (res.headers.get('etag') || '').replace(/^W\/|"/g, '').toLowerCase();
