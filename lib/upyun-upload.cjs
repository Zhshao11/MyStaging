const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

function trimSlashes(value) {
  return String(value || '').replace(/^\/+|\/+$/g, '');
}

function normalizeRemotePath(value) {
  const normalized = String(value || '').split(/[\\/]+/).filter(Boolean).join('/');
  if (!normalized || normalized.includes('..')) {
    throw new Error('Invalid UPYUN object path');
  }
  return `/${normalized}`;
}

function encodeRemotePath(value) {
  return normalizeRemotePath(value)
    .split('/')
    .map((segment, index) => (index === 0 ? '' : encodeURIComponent(segment)))
    .join('/');
}

function createUpyunUploadBridge(options = {}) {
  const serviceName = String(options.serviceName || '').trim();
  const operatorName = String(options.operatorName || '').trim();
  const operatorPassword = String(options.operatorPassword || '');
  const apiDomain = String(options.apiDomain || 'v0.api.upyun.com').trim();
  const objectPrefix = trimSlashes(options.objectPrefix || 'client-uploads-staging');
  const uploadTtlDays = Math.min(180, Math.max(1, Number(options.uploadTtlDays || 1)));
  const configured = Boolean(serviceName && operatorName && operatorPassword);
  const importPromises = new Map();
  const passwordMd5 = configured
    ? crypto.createHash('md5').update(operatorPassword, 'utf8').digest('hex')
    : '';

  function assertConfigured() {
    if (!configured) {
      const error = new Error('又拍云未配置，请设置 UPYUN_SERVICE、UPYUN_OPERATOR 和 UPYUN_PASSWORD');
      error.code = 'UPYUN_NOT_CONFIGURED';
      throw error;
    }
  }

  function createSignature(data) {
    return crypto.createHmac('sha1', passwordMd5).update(data, 'utf8').digest('base64');
  }

  function buildObjectPath(taskId, relativePath) {
    assertConfigured();
    const extension = path.posix.extname(String(relativePath || '')).slice(0, 20);
    const objectId = crypto
      .createHmac('sha256', operatorPassword)
      .update(String(taskId || ''))
      .update('\0')
      .update(String(relativePath || ''))
      .digest('hex');
    return normalizeRemotePath(`${objectPrefix}/${taskId}/${objectId}${extension}`);
  }

  function createFormTicket({ taskId, relativePath, fileSize, contentType }) {
    assertConfigured();
    const size = Number(fileSize);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error('无效的上传文件大小');
    }

    const objectPath = buildObjectPath(taskId, relativePath);
    const expiration = Math.floor(Date.now() / 1000) + 30 * 60;
    const policyData = {
      service: serviceName,
      'save-key': objectPath,
      expiration,
      'content-length': size,
      'content-length-range': `${size},${size}`,
      'content-type': String(contentType || 'application/octet-stream'),
      'x-upyun-meta-ttl': uploadTtlDays
    };
    const policy = Buffer.from(JSON.stringify(policyData), 'utf8').toString('base64');
    const signature = createSignature(`POST&/${serviceName}&${policy}`);

    return {
      provider: 'upyun',
      uploadUrl: `https://${apiDomain}/${encodeURIComponent(serviceName)}`,
      objectPath,
      policy,
      authorization: `UPYUN ${operatorName}:${signature}`,
      expiresAt: expiration
    };
  }

  function createRestHeaders(method, objectPath) {
    assertConfigured();
    const date = new Date().toUTCString();
    const encodedObjectPath = encodeRemotePath(objectPath);
    const uri = `/${encodeURIComponent(serviceName)}${encodedObjectPath}`;
    const signature = createSignature(`${method}&${uri}&${date}`);
    return {
      uri,
      headers: {
        Authorization: `UPYUN ${operatorName}:${signature}`,
        Date: date
      }
    };
  }

  async function request(method, objectPath, { timeoutMs = 60_000 } = {}) {
    const { uri, headers } = createRestHeaders(method, objectPath);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`https://${apiDomain}${uri}`, {
        method,
        headers,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async function getObjectState(objectPath) {
    const response = await request('HEAD', objectPath, { timeoutMs: 30_000 });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`又拍云文件检查失败：HTTP ${response.status}`);
    }
    const size = Number(response.headers.get('x-upyun-file-size') || response.headers.get('content-length'));
    return {
      size: Number.isFinite(size) ? size : -1,
      contentMd5: response.headers.get('content-md5') || ''
    };
  }

  async function deleteObject(objectPath) {
    const response = await request('DELETE', objectPath, { timeoutMs: 30_000 });
    if (response.ok || response.status === 404) return true;
    const message = String(await response.text().catch(() => '')).slice(0, 200);
    throw new Error(`又拍云临时文件删除失败：HTTP ${response.status}${message ? ` ${message}` : ''}`);
  }

  async function getFormTicket(params) {
    const objectPath = buildObjectPath(params.taskId, params.relativePath);
    const remoteState = await getObjectState(objectPath);
    const expectedSize = Number(params.fileSize);
    if (remoteState && remoteState.size === expectedSize) {
      return {
        provider: 'upyun',
        objectPath,
        alreadyUploaded: true
      };
    }
    if (remoteState) {
      await deleteObject(objectPath);
    }
    return createFormTicket(params);
  }

  async function importObject(params) {
    const key = path.resolve(params.targetPath);
    if (importPromises.has(key)) {
      return importPromises.get(key);
    }
    const promise = importObjectOnce(params).finally(() => importPromises.delete(key));
    importPromises.set(key, promise);
    return promise;
  }

  async function importObjectOnce({ taskId, relativePath, expectedSize, targetPath }) {
    assertConfigured();
    const objectPath = buildObjectPath(taskId, relativePath);
    const expected = Number(expectedSize);
    const currentSize = getFileSize(targetPath);
    if (currentSize === expected) {
      await deleteObject(objectPath).catch(() => false);
      return { completed: true, skipped: true, objectPath, size: currentSize };
    }

    const remoteState = await getObjectState(objectPath);
    if (!remoteState) {
      throw new Error(`又拍云临时文件不存在：${relativePath}`);
    }
    if (remoteState.size !== expected) {
      throw new Error(`又拍云文件大小不一致：${relativePath}`);
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.upyun-part`;
    fs.rmSync(tempPath, { force: true });
    const response = await request('GET', objectPath, { timeoutMs: 30 * 60_000 });
    if (!response.ok || !response.body) {
      throw new Error(`从又拍云下载失败：HTTP ${response.status}`);
    }

    try {
      await pipeline(
        Readable.fromWeb(response.body),
        fs.createWriteStream(tempPath, { flags: 'w' })
      );
      const downloadedSize = getFileSize(tempPath);
      if (downloadedSize !== expected) {
        throw new Error(`又拍云文件下载不完整：${relativePath}`);
      }
      fs.renameSync(tempPath, targetPath);
      fs.rmSync(`${targetPath}.part`, { force: true });
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw error;
    }

    let cloudDeleteError = '';
    const deleted = await deleteObject(objectPath).catch(error => {
      cloudDeleteError = error.message;
      return false;
    });
    return {
      completed: true,
      skipped: false,
      objectPath,
      size: expected,
      cloudDeleted: deleted,
      cloudDeleteError
    };
  }

  return {
    configured,
    serviceName,
    provider: 'upyun',
    getFormTicket,
    importObject
  };
}

function getFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (_error) {
    return null;
  }
}

module.exports = {
  createUpyunUploadBridge
};
