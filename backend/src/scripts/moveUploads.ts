/**
 * Copies files from this server's uploads folder to the private R2 bucket.
 *
 * Run inside the backend container, where the uploads and the R2_* keys are:
 *
 *   npm run uploads:move                    Report only. Changes nothing.
 *   npm run uploads:move -- --copy          Copy what is missing, then check it.
 *   npm run uploads:move -- --delete-local  Delete local files that are safely stored.
 *
 * Safe to run again at any point. A local file is deleted only when the copy in
 * the bucket has the same size and the same MD5, checked again at that moment.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { UPLOAD_DIR } from '../utils/fileUpload';
import { headObject, objectStorageEnabled, putObject } from '../utils/objectStorage';

dotenv.config();

const copy = process.argv.includes('--copy');
const deleteLocal = process.argv.includes('--delete-local');

const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function md5Of(file: string): Promise<string> {
  const hash = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** The name to download as: uploads carry a 12-character suffix that nobody needs to see. */
const downloadName = (filename: string): string => filename.replace(/-[0-9a-f]{12}(\.[^.]*)?$/, '$1');

async function isStored(filename: string, size: number, md5: string): Promise<boolean> {
  const remote = await headObject(filename);
  return remote !== null && remote.size === size && remote.md5 === md5;
}

async function main(): Promise<void> {
  if (!objectStorageEnabled()) {
    console.error('The R2_* variables are not set here, so there is nowhere to copy to.');
    process.exit(2);
  }

  const entries = await fs.promises.readdir(UPLOAD_DIR, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && !entry.name.startsWith('.')).map((entry) => entry.name);
  const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);

  let bytes = 0;
  let stored = 0;
  let copied = 0;
  let deleted = 0;
  const problems: string[] = [];

  for (const filename of files) {
    const file = path.join(UPLOAD_DIR, filename);
    try {
      const { size } = await fs.promises.stat(file);
      const md5 = await md5Of(file);
      bytes += size;

      let safe = await isStored(filename, size, md5);
      if (!safe && copy) {
        await putObject(filename, file, downloadName(filename));
        safe = await isStored(filename, size, md5);
        if (!safe) throw new Error('the stored copy does not match');
        copied += 1;
      }
      if (safe) stored += 1;
      if (safe && deleteLocal) {
        await fs.promises.unlink(file);
        deleted += 1;
      }
    } catch (error) {
      problems.push(`${filename}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(`${files.length} files on this server (${megabytes(bytes)})`);
  console.log(`${stored} safely in the bucket, ${files.length - stored} not`);
  if (copy) console.log(`${copied} copied now`);
  if (deleteLocal) console.log(`${deleted} deleted from this server`);
  if (folders.length) console.log(`Skipped folders: ${folders.join(', ')}`);
  if (problems.length) {
    console.error(`${problems.length} problems:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  if (!copy && !deleteLocal && stored < files.length) console.log('Nothing was changed. Add --copy to copy them.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
