const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

async function prepareResultVisualizations(options) {
  const dataDir = path.resolve(options.dataDir);
  const outputDir = path.resolve(options.outputDir);
  const generation = await runGenerator(dataDir, outputDir, options);
  const signature = options.skipSignature
    ? { hash: '', files: generation.files || 0 }
    : createOutputSignature(outputDir);
  let upload = null;
  let uploadSkipped = false;
  let uploadError = null;

  if (options.upload && options.uploader && signature.files > 0) {
    const manifestPath = path.join(outputDir, '.upload-manifest.json');
    const previous = readJson(manifestPath);
    const prefixKey = `${options.imagePrefix || ''}|${options.thumbPrefix || ''}`;

    if (previous?.hash === signature.hash && previous?.prefixKey === prefixKey) {
      uploadSkipped = true;
      upload = previous.upload || null;
    } else {
      try {
        upload = await options.uploader.uploadAllImages();
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(manifestPath, `${JSON.stringify({
          hash: signature.hash,
          files: signature.files,
          prefixKey,
          upload,
          uploadedAt: new Date().toISOString()
        }, null, 2)}\n`);
      } catch (err) {
        uploadSkipped = true;
        uploadError = err.message;
      }
    }
  }

  return {
    ...generation,
    upload,
    uploadSkipped,
    uploadError,
    signature: {
      hash: signature.hash,
      files: signature.files
    }
  };
}

function prepareGeneratorArgs(dataDir, outputDir, options = {}) {
  const args = [
    path.join(__dirname, 'generate_result_visuals.py'),
    '--data-dir',
    dataDir,
    '--output-dir',
    outputDir,
    '--max-edge',
    String(options.maxEdge || process.env.RESULT_VIS_MAX_EDGE || 2560)
  ];

  if (options.imagePath) {
    args.push('--image-path', options.imagePath);
  }
  if (options.includeNormal) {
    args.push('--include-normal');
  }

  return args;
}

function runGenerator(dataDir, outputDir, options = {}) {
  const pythonBin = options.pythonBin || process.env.PYTHON_BIN || 'python3';
  return new Promise((resolve, reject) => {
    execFile(
      pythonBin,
      prepareGeneratorArgs(dataDir, outputDir, options),
      { maxBuffer: 20 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || stdout || err.message).trim()));
          return;
        }

        const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
        const jsonLine = lines[lines.length - 1] || '{}';
        try {
          resolve(JSON.parse(jsonLine));
        } catch (parseErr) {
          reject(new Error(`Failed to parse visualization output: ${parseErr.message}`));
        }
      }
    );
  });
}

function createOutputSignature(outputDir) {
  const files = listImages(outputDir);
  const hash = crypto.createHash('sha1');
  for (const filePath of files) {
    const stat = fs.statSync(filePath);
    const relativePath = path.relative(outputDir, filePath).split(path.sep).join('/');
    hash.update(`${relativePath}:${stat.size}:${stat.mtimeMs}\n`);
  }

  return {
    files: files.length,
    hash: hash.digest('hex')
  };
}

function listImages(dir) {
  const result = [];
  if (!fs.existsSync(dir)) return result;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listImages(fullPath));
    } else if (/\.(jpe?g|png)$/i.test(entry.name)) {
      result.push(fullPath);
    }
  }

  return result.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return null;
  }
}

module.exports = {
  prepareResultVisualizations
};
