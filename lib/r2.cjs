const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

function createR2Uploader(options) {
  const rootDir = options.rootDir;
  const baseDir = options.baseDir;
  const thumbWidth = Number(options.thumbWidth || process.env.THUMB_WIDTH || 320);
  const imagePrefix = trimSlashes(options.imagePrefix || process.env.IMAGE_CDN_PREFIX || 'images');
  const thumbPrefix = trimSlashes(options.thumbPrefix || process.env.THUMB_CDN_PREFIX || 'thumbs');
  const visPrefix = trimSlashes(options.visPrefix || process.env.VIS_CDN_PREFIX || 'vis');
  const visThumbPrefix = trimSlashes(options.visThumbPrefix || process.env.VIS_THUMB_CDN_PREFIX || 'vis-thumbs');
  const thumbCacheDir = options.thumbCacheDir || path.resolve(rootDir, '.cache/r2-thumbs');

  function assertConfigured() {
    const requiredEnv = [
      'R2_ACCOUNT_ID',
      'R2_BUCKET',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY'
    ];

    const missing = requiredEnv.filter((key) => !process.env[key]);
    if (missing.length) {
      throw new Error(`Missing required env: ${missing.join(', ')}`);
    }
  }

  async function uploadAllImages() {
    assertConfigured();
    const files = listImages(baseDir, (filePath) => {
      const relativePath = toPosix(path.relative(baseDir, filePath));
      return !relativePath.startsWith('vis/');
    });

    return uploadFiles(files, baseDir, imagePrefix, thumbPrefix);
  }

  async function uploadImagesFromDir(sourceDir, prefixes = {}) {
    assertConfigured();
    const absoluteSourceDir = path.resolve(sourceDir);
    const files = listImages(absoluteSourceDir);
    return uploadFiles(
      files,
      absoluteSourceDir,
      trimSlashes(prefixes.imagePrefix || imagePrefix),
      trimSlashes(prefixes.thumbPrefix || thumbPrefix)
    );
  }

  async function uploadVisImages() {
    assertConfigured();
    const visDir = path.join(baseDir, 'vis');
    if (!fs.existsSync(visDir)) {
      return { files: 0, objects: 0 };
    }

    const files = listImages(visDir);
    return uploadFiles(files, visDir, visPrefix, visThumbPrefix);
  }

  async function listVisImages() {
    assertConfigured();
    const keys = await listObjectKeys(`${visPrefix}/`);
    return keys
      .map((key) => key.slice(`${visPrefix}/`.length))
      .filter((key) => /\.(jpe?g|png)$/i.test(key))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  async function uploadFiles(files, relativeRoot, originalPrefix, thumbnailPrefix) {
    let objects = 0;
    for (const filePath of files) {
      const relativePath = toPosix(path.relative(relativeRoot, filePath));
      const originalKey = joinKey(originalPrefix, relativePath);
      const thumbPath = await ensureThumbFile(filePath, relativeRoot);
      const thumbKey = joinKey(thumbnailPrefix, `${relativePath}.webp`);

      await uploadFile(originalKey, filePath, getContentType(filePath));
      await uploadFile(thumbKey, thumbPath, 'image/webp');

      objects += 2;
      if (options.onProgress) {
        options.onProgress({ objects, totalObjects: files.length * 2, relativePath });
      }
    }

    return { files: files.length, objects };
  }

  function ensureThumbFile(sourcePath, relativeRoot) {
    return new Promise((resolve, reject) => {
      const sourceStat = fs.statSync(sourcePath);
      const relativePath = toPosix(path.relative(relativeRoot, sourcePath));
      const cacheKey = crypto
        .createHash('sha1')
        .update(`${relativePath}:${sourceStat.mtimeMs}:${sourceStat.size}:${thumbWidth}`)
        .digest('hex');
      const thumbPath = path.join(thumbCacheDir, `${cacheKey}.webp`);

      if (fs.existsSync(thumbPath)) {
        resolve(thumbPath);
        return;
      }

      fs.mkdirSync(path.dirname(thumbPath), { recursive: true });
      execFile(
        'cwebp',
        [
          '-quiet',
          '-q',
          '70',
          '-resize',
          String(thumbWidth),
          '0',
          sourcePath,
          '-o',
          thumbPath
        ],
      (err) => {
          if (!err) {
            resolve(thumbPath);
            return;
          }

          createThumbWithPython(sourcePath, thumbPath, thumbWidth)
            .then(() => resolve(thumbPath))
            .catch(() => reject(err));
        }
      );
    });
  }

  async function uploadFile(key, filePath, contentType) {
    const body = fs.readFileSync(filePath);
    const url = `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${encodeURIComponent(process.env.R2_BUCKET)}/${encodeKey(key)}`;
    const headers = createSignedHeaders('PUT', url, body, contentType);
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Upload failed ${res.status} ${res.statusText} for ${key}: ${text}`);
    }
  }

  async function listObjectKeys(prefix) {
    const keys = [];
    let continuationToken = '';

    do {
      const searchParams = new URLSearchParams({
        'list-type': '2',
        prefix
      });
      if (continuationToken) {
        searchParams.set('continuation-token', continuationToken);
      }

      const url = `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${encodeURIComponent(process.env.R2_BUCKET)}?${searchParams.toString()}`;
      const headers = createSignedHeaders('GET', url, Buffer.alloc(0), '');
      delete headers['content-type'];

      const res = await fetch(url, {
        method: 'GET',
        headers
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`List R2 objects failed ${res.status} ${res.statusText}: ${text}`);
      }

      const xml = await res.text();
      keys.push(...extractXmlValues(xml, 'Key').map(decodeXml));
      const isTruncated = extractXmlValues(xml, 'IsTruncated')[0] === 'true';
      continuationToken = isTruncated
        ? decodeXml(extractXmlValues(xml, 'NextContinuationToken')[0] || '')
        : '';
    } while (continuationToken);

    return keys;
  }

  return {
    uploadAllImages,
    uploadImagesFromDir,
    uploadVisImages,
    listVisImages
  };
}

function createThumbWithPython(sourcePath, thumbPath, thumbWidth) {
  return new Promise((resolve, reject) => {
    const script = [
      'import sys',
      'from PIL import Image, ImageOps',
      'source, target, width = sys.argv[1], sys.argv[2], int(sys.argv[3])',
      'with Image.open(source) as image:',
      '    image = ImageOps.exif_transpose(image).convert("RGB")',
      '    ratio = width / image.width if image.width else 1',
      '    height = max(1, int(image.height * ratio))',
      '    image = image.resize((width, height), Image.LANCZOS)',
      '    image.save(target, "WEBP", quality=70)'
    ].join('\n');

    execFile(
      process.env.PYTHON_BIN || 'python3',
      ['-c', script, sourcePath, thumbPath, String(thumbWidth)],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

function listImages(dir, filter = () => true) {
  const result = [];
  if (!fs.existsSync(dir)) return result;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listImages(fullPath, filter));
    } else if (/\.(jpe?g|png)$/i.test(entry.name) && filter(fullPath)) {
      result.push(fullPath);
    }
  }

  return result.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function createSignedHeaders(method, url, body, contentType) {
  const parsedUrl = new URL(url);
  const now = new Date();
  const amzDate = toAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const payloadHash = sha256Hex(body);
  const canonicalUri = parsedUrl.pathname
    .split('/')
    .map((part) => encodeURIComponent(decodeURIComponent(part)))
    .join('/');

  const canonicalHeaderPairs = [
    ['host', parsedUrl.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate]
  ];
  if (contentType) {
    canonicalHeaderPairs.unshift(['content-type', contentType]);
  }
  const canonicalHeaders = canonicalHeaderPairs
    .map(([key, value]) => `${key}:${value}`)
    .join('\n') + '\n';
  const signedHeaders = canonicalHeaderPairs.map(([key]) => key).join(';');
  const canonicalRequest = [
    method,
    canonicalUri,
    getCanonicalQueryString(parsedUrl),
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');
  const signingKey = getSignatureKey(process.env.R2_SECRET_ACCESS_KEY, dateStamp, region, service);
  const signature = hmacHex(signingKey, stringToSign);
  const authorization = [
    `AWS4-HMAC-SHA256 Credential=${process.env.R2_ACCESS_KEY_ID}/${credentialScope}`,
    `SignedHeaders=${signedHeaders}`,
    `Signature=${signature}`
  ].join(', ');

  const headers = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization
  };
  if (contentType) {
    headers['content-type'] = contentType;
  }

  return headers;
}

function getSignatureKey(secretKey, dateStamp, regionName, serviceName) {
  const kDate = hmac(Buffer.from(`AWS4${secretKey}`, 'utf8'), dateStamp);
  const kRegion = hmac(kDate, regionName);
  const kService = hmac(kRegion, serviceName);
  return hmac(kService, 'aws4_request');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hmac(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest();
}

function hmacHex(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}

function toAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  return 'application/octet-stream';
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function trimSlashes(value) {
  return value.replace(/^\/+|\/+$/g, '');
}

function joinKey(...parts) {
  return parts.filter(Boolean).join('/');
}

function encodeKey(key) {
  return key.split('/').map(encodeURIComponent).join('/');
}

function getCanonicalQueryString(url) {
  return Array.from(url.searchParams.entries())
    .sort(([keyA, valueA], [keyB, valueB]) => {
      const keyCompare = keyA.localeCompare(keyB);
      if (keyCompare !== 0) return keyCompare;
      return valueA.localeCompare(valueB);
    })
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .join('&');
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function extractXmlValues(xml, tagName) {
  const pattern = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'g');
  const values = [];
  let match;
  while ((match = pattern.exec(xml)) !== null) {
    values.push(match[1]);
  }
  return values;
}

function decodeXml(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

module.exports = {
  createR2Uploader,
  listImages
};
