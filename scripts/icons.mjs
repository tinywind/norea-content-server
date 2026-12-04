import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cssPath = join(root, 'web/admin.css');
const webDir = join(root, 'web');

const readToken = (css, name) => {
  const match = css.match(new RegExp(`--${name}\\s*:\\s*(#[\\da-fA-F]{3,8})\\s*[;}]`));
  if (!match) throw new Error(`Missing CSS token --${name} in web/admin.css`);
  return match[1].toLowerCase();
};

const readRootBackground = css => {
  const rootMatch = css.match(/:root\s*\{([^}]*)\}/);
  const bgMatch = rootMatch?.[1].match(/background\s*:\s*(#[\da-fA-F]{3,8})\s*[;}]/);
  if (!bgMatch) throw new Error('Missing :root background color in web/admin.css');
  return bgMatch[1].toLowerCase();
};

const parseHexRgb = hex => {
  const digits = hex.slice(1);
  const full = digits.length === 3 || digits.length === 4
    ? digits.slice(0, 3).replaceAll(/./g, ch => ch + ch)
    : digits.slice(0, 6);
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
};

// Rasterizes the 32x32 brand mark:
//   <rect width="32" height="32" rx="7" fill="var(--ink)"/>
//   <path d="M16 5 27 16 16 27 5 16Z" fill="none" stroke="var(--brand-mark)" stroke-width="3"/>
// Using 8x8 supersampling for crisp anti-aliased edges at every icon size.
const DIAMOND_RADIUS = 11;
const DIAMOND_HALF_STROKE_L1 = 1.5 * Math.SQRT2;
const ROUNDED_RECT_RADIUS = 7;
const ROUNDED_RECT_INNER = 16 - ROUNDED_RECT_RADIUS;

export function renderIconRgba(size, palette) {
  const { ink, brandMark } = palette;
  const supersample = 8;
  const samples = supersample * supersample;
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aCount = 0;
      for (let sy = 0; sy < supersample; sy += 1) {
        const y = ((py + (sy + 0.5) / supersample) / size) * 32;
        const dy = Math.abs(y - 16);
        const qy = Math.max(0, dy - ROUNDED_RECT_INNER);
        for (let sx = 0; sx < supersample; sx += 1) {
          const x = ((px + (sx + 0.5) / supersample) / size) * 32;
          const dx = Math.abs(x - 16);
          const qx = Math.max(0, dx - ROUNDED_RECT_INNER);
          let rgb;
          if (qx * qx + qy * qy <= ROUNDED_RECT_RADIUS * ROUNDED_RECT_RADIUS) {
            rgb = ink;
          }
          const l1 = dx + dy;
          if (
            l1 >= DIAMOND_RADIUS - DIAMOND_HALF_STROKE_L1
            && l1 <= DIAMOND_RADIUS + DIAMOND_HALF_STROKE_L1
          ) {
            rgb = brandMark;
          }
          if (rgb) {
            rSum += rgb[0];
            gSum += rgb[1];
            bSum += rgb[2];
            aCount += 1;
          }
        }
      }
      if (aCount > 0) {
        const offset = (py * size + px) * 4;
        rgba[offset] = Math.round(rSum / aCount);
        rgba[offset + 1] = Math.round(gSum / aCount);
        rgba[offset + 2] = Math.round(bSum / aCount);
        rgba[offset + 3] = Math.round((aCount * 255) / samples);
      }
    }
  }
  return rgba;
}

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}

const crc32 = bytes => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, data) => {
  const typeBytes = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
};

export function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(raw, y * stride + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const encodeIcoDib = (size, rgba) => {
  const xorSize = size * size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andSize = andRowStride * size;
  const dib = Buffer.alloc(40 + xorSize + andSize);
  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(size, 4);
  dib.writeInt32LE(size * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(xorSize + andSize, 20);
  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y;
    const xorRow = 40 + y * size * 4;
    const andRow = 40 + xorSize + y * andRowStride;
    for (let x = 0; x < size; x += 1) {
      const src = (srcY * size + x) * 4;
      const dst = xorRow + x * 4;
      dib[dst] = rgba[src + 2];
      dib[dst + 1] = rgba[src + 1];
      dib[dst + 2] = rgba[src];
      dib[dst + 3] = rgba[src + 3];
      if (rgba[src + 3] === 0) dib[andRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return dib;
};

export function encodeIco(frames) {
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  const payloads = frames.map(({ size, rgba }, index) => {
    const dib = encodeIcoDib(size, rgba);
    const entry = 6 + index * 16;
    header[entry] = size === 256 ? 0 : size;
    header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(dib.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += dib.length;
    return dib;
  });
  return Buffer.concat([header, ...payloads]);
}

export async function buildIconAssets() {
  const css = await readFile(cssPath, 'utf8');
  const inkHex = readToken(css, 'ink');
  const brandMarkHex = readToken(css, 'brand-mark');
  const backgroundHex = readRootBackground(css);
  const palette = {
    ink: parseHexRgb(inkHex),
    brandMark: parseHexRgb(brandMarkHex),
  };

  const svg = `<!-- Generated by pnpm icons:generate from web/admin.css. -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="Norea Content Server">
  <rect width="32" height="32" rx="7" fill="${inkHex}"/>
  <path d="M16 5 27 16 16 27 5 16Z" fill="none" stroke="${brandMarkHex}" stroke-width="3"/>
</svg>
`;

  const manifest = `${JSON.stringify({
    name: 'Norea Content Server',
    short_name: 'Norea',
    start_url: '/admin/',
    display: 'standalone',
    background_color: backgroundHex,
    theme_color: inkHex,
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
      { src: '/favicon-96x96.png', sizes: '96x96', type: 'image/png' },
      { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  }, null, 2)}\n`;

  return [
    { label: 'web/icon.svg', path: join(webDir, 'icon.svg'), content: Buffer.from(svg, 'utf8') },
    {
      label: 'web/favicon.ico',
      path: join(webDir, 'favicon.ico'),
      content: encodeIco([16, 32, 48].map(size => ({ size, rgba: renderIconRgba(size, palette) }))),
    },
    {
      label: 'web/favicon-96x96.png',
      path: join(webDir, 'favicon-96x96.png'),
      content: encodePng(96, renderIconRgba(96, palette)),
    },
    {
      label: 'web/apple-touch-icon.png',
      path: join(webDir, 'apple-touch-icon.png'),
      content: encodePng(180, renderIconRgba(180, palette)),
    },
    {
      label: 'web/site.webmanifest',
      path: join(webDir, 'site.webmanifest'),
      content: Buffer.from(manifest, 'utf8'),
    },
  ];
}

export async function verifyIconAssets() {
  const assets = await buildIconAssets();
  const mismatches = [];
  for (const asset of assets) {
    let existing;
    try {
      existing = await readFile(asset.path);
    } catch {
      existing = undefined;
    }
    if (!existing || !existing.equals(asset.content)) {
      mismatches.push(`${asset.label} is out of sync: run pnpm icons:generate`);
    }
  }
  return mismatches;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const assets = await buildIconAssets();
  if (process.argv.includes('--generate')) {
    for (const asset of assets) await writeFile(asset.path, asset.content);
  }
  const mismatches = await verifyIconAssets();
  if (mismatches.length) {
    console.error(mismatches.join('\n'));
    process.exitCode = 1;
  }
}
