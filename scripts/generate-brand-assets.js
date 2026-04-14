#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

function loadSharp(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'workspace', 'frontend', 'node_modules', 'sharp'),
    path.join(repoRoot, 'packages', 'launcher', 'node_modules', 'sharp'),
    'sharp',
  ];

  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {}
  }

  throw new Error('Could not find sharp. Install dependencies in workspace/frontend or packages/launcher first.');
}

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function isNearWhite(r, g, b) {
  return r >= 242 && g >= 242 && b >= 242;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function estimateBrandColor(data) {
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  let count = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    if (!a || isNearWhite(r, g, b)) continue;
    const brightness = (r + g + b) / 3;
    if (brightness > 176) continue;
    totalR += r;
    totalG += g;
    totalB += b;
    count += 1;
  }

  if (!count) {
    return { r: 29, g: 35, b: 74 };
  }

  return {
    r: Math.round(totalR / count),
    g: Math.round(totalG / count),
    b: Math.round(totalB / count),
  };
}

function normalizeAgainstWhite(data, brandColor) {
  const out = Buffer.alloc(data.length);

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];

    if (!a || isNearWhite(r, g, b)) {
      continue;
    }

    const channels = [
      (255 - r) / Math.max(1, 255 - brandColor.r),
      (255 - g) / Math.max(1, 255 - brandColor.g),
      (255 - b) / Math.max(1, 255 - brandColor.b),
    ];

    const coverage = clamp01((channels[0] + channels[1] + channels[2]) / 3);
    out[i] = brandColor.r;
    out[i + 1] = brandColor.g;
    out[i + 2] = brandColor.b;
    out[i + 3] = Math.round(coverage * 255);
  }

  return out;
}

function cropOpaquePixels(data, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      if (data[offset + 3] <= 16) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) {
    throw new Error('The provided image does not contain a visible mark after background removal.');
  }

  const croppedWidth = maxX - minX + 1;
  const croppedHeight = maxY - minY + 1;
  const cropped = Buffer.alloc(croppedWidth * croppedHeight * 4);

  for (let y = 0; y < croppedHeight; y += 1) {
    const sourceStart = ((minY + y) * width + minX) * 4;
    const sourceEnd = sourceStart + croppedWidth * 4;
    const targetStart = y * croppedWidth * 4;
    data.copy(cropped, targetStart, sourceStart, sourceEnd);
  }

  return { data: cropped, width: croppedWidth, height: croppedHeight };
}

function tint(resized, mode) {
  const out = Buffer.from(resized.data);

  for (let i = 0; i < out.length; i += 4) {
    const alpha = out[i + 3];
    if (!alpha) continue;

    if (mode === 'white') {
      out[i] = 255;
      out[i + 1] = 255;
      out[i + 2] = 255;
    } else if (mode === 'black') {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
    }
  }

  return { data: out, width: resized.width, height: resized.height };
}

function placeOnCanvas(mark, size) {
  const canvas = Buffer.alloc(size * size * 4);
  const left = Math.floor((size - mark.width) / 2);
  const top = Math.floor((size - mark.height) / 2);

  for (let y = 0; y < mark.height; y += 1) {
    const sourceStart = y * mark.width * 4;
    const sourceEnd = sourceStart + mark.width * 4;
    const targetStart = ((top + y) * size + left) * 4;
    mark.data.copy(canvas, targetStart, sourceStart, sourceEnd);
  }

  return canvas;
}

function buildIco(images) {
  const count = images.length;
  const header = Buffer.alloc(6 + 16 * count);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  const payloads = [];

  images.forEach((image, index) => {
    const entryOffset = 6 + index * 16;
    header[entryOffset] = image.size >= 256 ? 0 : image.size;
    header[entryOffset + 1] = image.size >= 256 ? 0 : image.size;
    header[entryOffset + 2] = 0;
    header[entryOffset + 3] = 0;
    header.writeUInt16LE(1, entryOffset + 4);
    header.writeUInt16LE(32, entryOffset + 6);
    header.writeUInt32LE(image.buffer.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += image.buffer.length;
    payloads.push(image.buffer);
  });

  return Buffer.concat([header, ...payloads]);
}

function buildIcns(images) {
  const typeMap = new Map([
    [16, 'icp4'],
    [32, 'icp5'],
    [64, 'icp6'],
    [128, 'ic07'],
    [256, 'ic08'],
    [512, 'ic09'],
    [1024, 'ic10'],
  ]);

  const chunks = [];
  let totalLength = 8;

  for (const image of images) {
    const type = typeMap.get(image.size);
    if (!type) continue;
    const chunk = Buffer.alloc(8 + image.buffer.length);
    chunk.write(type, 0, 4, 'ascii');
    chunk.writeUInt32BE(chunk.length, 4);
    image.buffer.copy(chunk, 8);
    chunks.push(chunk);
    totalLength += chunk.length;
  }

  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(totalLength, 4);
  return Buffer.concat([header, ...chunks]);
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const inputPath = process.argv[2];

  if (!inputPath) {
    throw new Error('Usage: node scripts/generate-brand-assets.js <path-to-source-png>');
  }

  if (!fs.existsSync(inputPath)) {
    throw new Error(`Source image not found: ${inputPath}`);
  }

  const sharp = loadSharp(repoRoot);
  const { data, info } = await sharp(inputPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const brandColor = estimateBrandColor(data);
  const normalized = normalizeAgainstWhite(data, brandColor);
  const mark = cropOpaquePixels(normalized, info.width, info.height);

  async function renderPng(size, mode = 'original') {
    const target = Math.max(1, Math.round(size * 0.82));
    const resized = await sharp(mark.data, {
      raw: { width: mark.width, height: mark.height, channels: 4 },
    })
      .resize({
        width: target,
        height: target,
        fit: 'inside',
        kernel: sharp.kernel.lanczos3,
      })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const tinted = tint({
      data: resized.data,
      width: resized.info.width,
      height: resized.info.height,
    }, mode);

    return sharp(placeOnCanvas(tinted, size), {
      raw: { width: size, height: size, channels: 4 },
    })
      .png()
      .toBuffer();
  }

  const launcherAssetsDir = path.join(repoRoot, 'packages', 'launcher', 'assets');
  const frontendPublicDir = path.join(repoRoot, 'workspace', 'frontend', 'public');

  const pngCache = new Map();

  async function cachedPng(size, mode = 'original') {
    const key = `${size}:${mode}`;
    if (!pngCache.has(key)) {
      pngCache.set(key, await renderPng(size, mode));
    }
    return pngCache.get(key);
  }

  const writeBuffer = async (filePath, bufferPromise) => {
    ensureDir(filePath);
    fs.writeFileSync(filePath, await bufferPromise);
  };

  const launcherIcoSizes = [16, 32, 48, 64, 128, 256];
  const launcherIcnsSizes = [16, 32, 64, 128, 256, 512, 1024];
  const faviconIcoSizes = [16, 32, 48];

  await writeBuffer(path.join(launcherAssetsDir, 'icon.png'), cachedPng(1024, 'original'));
  await writeBuffer(path.join(launcherAssetsDir, 'tray-icon.png'), cachedPng(16, 'original'));
  await writeBuffer(path.join(launcherAssetsDir, 'tray-icon@2x.png'), cachedPng(32, 'original'));
  await writeBuffer(path.join(launcherAssetsDir, 'tray-iconTemplate.png'), cachedPng(16, 'black'));
  await writeBuffer(path.join(launcherAssetsDir, 'tray-iconTemplate@2x.png'), cachedPng(32, 'black'));

  fs.writeFileSync(
    path.join(launcherAssetsDir, 'icon.ico'),
    buildIco(await Promise.all(launcherIcoSizes.map(async (size) => ({
      size,
      buffer: await cachedPng(size, 'original'),
    })))),
  );

  fs.writeFileSync(
    path.join(launcherAssetsDir, 'icon.icns'),
    buildIcns(await Promise.all(launcherIcnsSizes.map(async (size) => ({
      size,
      buffer: await cachedPng(size, 'original'),
    })))),
  );

  await writeBuffer(path.join(frontendPublicDir, 'logo-icon.png'), cachedPng(512, 'original'));
  await writeBuffer(path.join(frontendPublicDir, 'logo-black.png'), cachedPng(512, 'original'));
  await writeBuffer(path.join(frontendPublicDir, 'logo-white.png'), cachedPng(512, 'white'));
  await writeBuffer(path.join(frontendPublicDir, 'favicon-16x16.png'), cachedPng(16, 'original'));
  await writeBuffer(path.join(frontendPublicDir, 'favicon-32x32.png'), cachedPng(32, 'original'));
  await writeBuffer(path.join(frontendPublicDir, 'apple-touch-icon.png'), cachedPng(180, 'original'));
  await writeBuffer(path.join(frontendPublicDir, 'android-chrome-192x192.png'), cachedPng(192, 'original'));
  await writeBuffer(path.join(frontendPublicDir, 'android-chrome-512x512.png'), cachedPng(512, 'original'));

  fs.writeFileSync(
    path.join(frontendPublicDir, 'favicon.ico'),
    buildIco(await Promise.all(faviconIcoSizes.map(async (size) => ({
      size,
      buffer: await cachedPng(size, 'original'),
    })))),
  );

  const outputs = [
    path.join(launcherAssetsDir, 'icon.png'),
    path.join(launcherAssetsDir, 'icon.ico'),
    path.join(launcherAssetsDir, 'icon.icns'),
    path.join(frontendPublicDir, 'logo-icon.png'),
    path.join(frontendPublicDir, 'logo-black.png'),
    path.join(frontendPublicDir, 'logo-white.png'),
    path.join(frontendPublicDir, 'favicon.ico'),
  ];

  process.stdout.write(`Generated brand assets from ${inputPath}\n${outputs.join('\n')}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
