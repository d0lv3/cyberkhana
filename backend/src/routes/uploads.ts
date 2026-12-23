import { Router, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { authenticate, AuthRequest } from '../middleware/auth';
import { UPLOAD_DIR } from '../utils/fileUpload';
import { objectStorageEnabled, signedDownloadUrl } from '../utils/objectStorage';
import { logger } from '../utils/logger';

/* ── Downloading challenge files and writeup PDFs ──
 *
 * Challenges store links as `/api/uploads/<name>`, and that stays true wherever
 * the bytes live: this route decides at request time. So old links keep
 * working, and nothing in the database had to change when files moved to R2.
 *
 * Downloads need a signed-in account. They are plain links the browser opens,
 * so it is the login cookie that carries the session here.
 */

/** Long enough to finish or resume a 100 MB file on a slow connection. */
const LINK_LIFETIME_SECONDS = 60 * 60;

async function sendUpload(res: Response, requested: string): Promise<void> {
  // Uploads are never nested, so anything path-like is reduced to its last part.
  const filename = path.basename(requested);
  if (!filename || filename.startsWith('.')) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  // Per-person answers: Cloudflare caches .zip and .pdf by extension otherwise.
  res.setHeader('Cache-Control', 'private, no-store');

  // A file still on this disk is served from it: local development, and any
  // file not yet copied to the bucket.
  const onDisk = await fs.promises.stat(path.join(UPLOAD_DIR, filename)).then((s) => s.isFile(), () => false);
  if (!onDisk && objectStorageEnabled()) {
    res.redirect(302, await signedDownloadUrl(filename, LINK_LIFETIME_SECONDS));
    return;
  }

  res.download(filename, filename, { root: UPLOAD_DIR, cacheControl: false }, (err) => {
    if (!err || res.headersSent) return;
    res.status(404).json({ error: 'File not found' });
  });
}

const handle = (param: string) => (req: AuthRequest, res: Response) => {
  const requested = String((req.params as Record<string, string>)[param] ?? '');
  sendUpload(res, requested).catch((error) => {
    logger.error('file.download.failed', { requested, error });
    if (!res.headersSent) res.status(500).json({ error: 'Could not open this file' });
  });
};

const router = Router();
router.get('/uploads/*', authenticate, handle('0'));
router.get('/download/*', authenticate, handle('0'));

export default router;
