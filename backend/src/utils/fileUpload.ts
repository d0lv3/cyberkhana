import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { deleteObject, objectStorageEnabled, putObject } from './objectStorage';

// Use __dirname for reliable path resolution regardless of where the process starts
export const UPLOAD_DIR = process.env.UPLOADS_DIR || path.join(__dirname, '..', '..', 'uploads');

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

/**
 * Sanitises a filename and makes it unique.
 *
 * The name was previously kept verbatim, so uploading a `files.zip` to one
 * challenge overwrote the `files.zip` of another — no error, and the first
 * challenge quietly became unsolvable. The short random suffix keeps the name
 * readable while guaranteeing a distinct path on disk.
 */
function sanitizeFilename(original: string): string {
  const ext = path.extname(original);
  const name = path.basename(original, ext);
  // Replace characters that break URLs: ? # % & + = and other unsafe chars
  const safeName = name.replace(/[?#%&+=@!$,;:'"^`{}|\\<>[\]]/g, '_').slice(0, 100) || 'file';
  const suffix = crypto.randomBytes(6).toString('hex');
  return `${safeName}-${suffix}${ext}`;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    cb(null, sanitizeFilename(file.originalname));
  }
});

const fileFilter = (req: any, file: Express.Multer.File, cb: any) => {
  if (file.mimetype === 'application/pdf') {
    cb(null, true);
  } else {
    cb(new Error('Only PDF files are allowed!'), false);
  }
};

const challengeFileStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    cb(null, sanitizeFilename(file.originalname));
  }
});

const challengeFileFilter = (req: any, file: Express.Multer.File, cb: any) => {
  // Allow all file types for challenge files
  cb(null, true);
};

export const uploadWriteupPdf = multer({
  // Browsers send names as UTF-8. multer assumes latin1, which garbles Arabic ones.
  defParamCharset: 'utf8',
  storage: storage,
  fileFilter: fileFilter,
  limits: {
    fileSize: 10 * 1024 * 1024,
    fields: 0 // No form here sends text fields; crafted names can hang the parser
  }
});

export const uploadChallengeFiles = multer({
  defParamCharset: 'utf8',
  storage: challengeFileStorage,
  fileFilter: challengeFileFilter,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB per file
    files: 10, // Maximum 10 files per challenge
    fields: 0
  }
});

/**
 * Moves files multer has just received to the private bucket, so the server
 * keeps no copy. All or nothing: if one of them fails, the others are removed
 * too and the caller reports the whole upload as failed.
 *
 * Without a bucket configured this does nothing, and the files stay on disk.
 */
export async function storeUploads(files: Express.Multer.File[]): Promise<void> {
  if (!objectStorageEnabled()) return;

  const results = await Promise.allSettled(files.map((file) => putObject(file.filename, file.path, file.originalname)));
  await Promise.all(files.map((file) => fs.promises.unlink(file.path).catch(() => undefined)));

  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (!failure) return;
  await Promise.all(files.map((file, i) =>
    results[i].status === 'fulfilled' ? deleteObject(file.filename).catch(() => undefined) : undefined));
  throw failure.reason;
}
