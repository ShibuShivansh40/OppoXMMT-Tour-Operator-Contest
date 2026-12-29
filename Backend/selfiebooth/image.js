/**
 * Server-side photo checks and processing.
 * - real file type from the file's first bytes (not the name or the browser's claim)
 * - full decode, so corrupt/fake images are rejected
 * - EXIF/GPS-free derivative + thumbnail (sharp drops metadata unless asked to keep it)
 * - sha256 (exact duplicates) and a 64-bit difference hash (near duplicates)
 */
const crypto = require('crypto');
const sharp = require('sharp');

sharp.cache(false);

const MAX_PIXELS = 120 * 1000 * 1000; // ~120 MP, guards against decompression bombs

function detectType(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

async function differenceHash(buf) {
  const px = await sharp(buf, { limitInputPixels: MAX_PIXELS })
    .rotate()
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer();
  let bits = '';
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits += px[y * 9 + x] < px[y * 9 + x + 1] ? '1' : '0';
    }
  }
  return BigInt('0b' + bits).toString(16).padStart(16, '0');
}

function hammingDistance(hexA, hexB) {
  let x = BigInt('0x' + hexA) ^ BigInt('0x' + hexB);
  let count = 0;
  while (x) { count += Number(x & 1n); x >>= 1n; }
  return count;
}

/**
 * @returns {Promise<{mime, width, height, sha256, dHash, derivative: Buffer, thumbnail: Buffer}>}
 * @throws Error with code 'UNSUPPORTED_IMAGE'
 */
async function processPhoto(buf) {
  const mime = detectType(buf);
  if (!mime) throw Object.assign(new Error('Not a JPEG/PNG'), { code: 'UNSUPPORTED_IMAGE' });

  let meta;
  try {
    meta = await sharp(buf, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).metadata();
  } catch (err) {
    throw Object.assign(new Error('Image could not be decoded: ' + err.message), { code: 'UNSUPPORTED_IMAGE' });
  }
  if (!['jpeg', 'png'].includes(meta.format)) {
    throw Object.assign(new Error(`Decoded format ${meta.format}`), { code: 'UNSUPPORTED_IMAGE' });
  }

  try {
    const base = () => sharp(buf, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
    const [derivative, thumbnail, dHash] = await Promise.all([
      base().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 85, mozjpeg: true }).toBuffer(),
      base().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 78, mozjpeg: true }).toBuffer(),
      differenceHash(buf)
    ]);
    const upright = (meta.orientation || 1) >= 5; // EXIF orientations 5-8 swap width/height
    return {
      mime,
      width: upright ? meta.height : meta.width,
      height: upright ? meta.width : meta.height,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      dHash,
      derivative,
      thumbnail
    };
  } catch (err) {
    throw Object.assign(new Error('Image processing failed: ' + err.message), { code: 'UNSUPPORTED_IMAGE' });
  }
}

module.exports = { detectType, processPhoto, hammingDistance };
