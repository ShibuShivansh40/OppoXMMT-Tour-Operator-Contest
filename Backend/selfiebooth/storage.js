/**
 * Photo storage for the selfie-booth campaign.
 *
 * Driver "s3"    - browser uploads straight to S3 with a presigned POST whose policy
 *                  enforces the size limit and content type. Objects stay PRIVATE.
 * Driver "local" - for localhost without AWS keys: browser PUTs to this server,
 *                  files land in Backend/.local-uploads/.
 *
 * SELFIE_STORAGE=s3|local overrides the automatic choice.
 */
const fs = require('fs/promises');
const path = require('path');
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { createPresignedPost } = require('@aws-sdk/s3-presigned-post');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { isProduction } = require('./config');

const hasS3Creds = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
const driver = (process.env.SELFIE_STORAGE || (hasS3Creds ? 's3' : 'local')).toLowerCase();
const bucket = (process.env.S3_BUCKET_NAME || 'oppoxmmt-tour-campaign-mumbai').trim();
const region = (process.env.AWS_REGION || 'ap-south-1').trim();
const prefix = (process.env.SELFIE_S3_PREFIX || (isProduction ? 'selfie-booth/' : 'selfie-booth-dev/')).replace(/^\/+/, '');
const LOCAL_ROOT = path.join(__dirname, '../.local-uploads');

if (driver === 's3' && !hasS3Creds) {
  throw new Error('[SelfieBooth] SELFIE_STORAGE=s3 but AWS credentials are missing.');
}

let s3 = null;
if (driver === 's3') {
  s3 = new S3Client({
    region,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID.trim(),
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY.trim()
    }
  });
}
console.log(`[SelfieBooth] Photo storage: ${driver === 's3' ? `S3 s3://${bucket}/${prefix}` : `local disk ${LOCAL_ROOT}`}`);

function key(...parts) {
  return prefix + parts.join('/');
}

function localPath(objectKey) {
  const resolved = path.resolve(LOCAL_ROOT, objectKey);
  if (!resolved.startsWith(path.resolve(LOCAL_ROOT) + path.sep)) throw new Error('Invalid object key');
  return resolved;
}

/** Where and how the browser should upload the original photo. */
async function createUploadTarget({ ticketId, objectKey, contentType, maxBytes }) {
  if (driver === 's3') {
    const { url, fields } = await createPresignedPost(s3, {
      Bucket: bucket,
      Key: objectKey,
      Conditions: [
        ['content-length-range', 1, maxBytes],
        ['eq', '$Content-Type', contentType]
      ],
      Fields: { 'Content-Type': contentType },
      Expires: 600
    });
    return { method: 'POST', url, fields };
  }
  return {
    method: 'PUT',
    url: `/api/selfiebooth/local-upload/${encodeURIComponent(ticketId)}`,
    headers: { 'Content-Type': contentType }
  };
}

/** Read an uploaded object, refusing anything larger than maxBytes. Returns null if missing. */
async function getObject(objectKey, maxBytes) {
  if (driver === 's3') {
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
      if (res.ContentLength > maxBytes) {
        res.Body.destroy?.();
        const err = new Error('Object too large');
        err.code = 'TOO_LARGE';
        throw err;
      }
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }
  try {
    const p = localPath(objectKey);
    const stat = await fs.stat(p);
    if (stat.size > maxBytes) {
      const err = new Error('Object too large');
      err.code = 'TOO_LARGE';
      throw err;
    }
    return await fs.readFile(p);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function putObject(objectKey, body, contentType) {
  if (driver === 's3') {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: body, ContentType: contentType }));
    return;
  }
  const p = localPath(objectKey);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, body);
}

/** Short-lived private link (admin use). Local driver returns an admin-only API path. */
async function signedGetUrl(objectKey, expiresIn = 900) {
  if (!objectKey) return null;
  if (driver === 's3') {
    return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: objectKey }), { expiresIn });
  }
  return `/api/selfiebooth/admin/local-file?key=${encodeURIComponent(objectKey)}`;
}

module.exports = { driver, prefix, key, createUploadTarget, getObject, putObject, signedGetUrl, localPath };
