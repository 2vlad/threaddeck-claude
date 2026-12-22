// Dependency-free QR Code generator (ISO/IEC 18004): byte mode, error correction level M,
// versions 1-40, with a compact half-block terminal renderer.

// Level M, indexed by version (index 0 is unused).
const ECC_PER_BLOCK = [
  0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCK_COUNT = [
  0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];
const FORMAT_BITS_M = 0b00;
const QUIET_ZONE = 4;

export const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

// --- Reed-Solomon over GF(2^8), polynomial 0x11D ------------------------------

function gfMultiply(a, b) {
  let product = 0;
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> bit) & 1) * a;
  }
  return product;
}

function generatorPolynomial(degree) {
  const poly = new Array(degree).fill(0);
  poly[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      poly[j] = gfMultiply(poly[j], root) ^ (poly[j + 1] ?? 0);
    }
    root = gfMultiply(root, 2);
  }
  return poly;
}

function eccCodewords(data, generator) {
  const remainder = new Array(generator.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift();
    remainder.push(0);
    generator.forEach((coefficient, i) => (remainder[i] ^= gfMultiply(coefficient, factor)));
  }
  return remainder;
}

// --- Layout -------------------------------------------------------------------

/** Data + ECC codewords that fit around the function patterns. */
function totalCodewords(version) {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    modules -= (25 * align - 10) * align - 55;
    if (version >= 7) modules -= 36;
  }
  return Math.floor(modules / 8);
}

function alignmentPositions(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const positions = [6];
  for (let pos = version * 4 + 10; positions.length < count; pos -= step) positions.splice(1, 0, pos);
  return positions;
}

function encodeData(bytes) {
  let version = 1;
  let capacity;
  let countBits;
  for (; ; version++) {
    if (version > 40) throw new RangeError("Text is too long for a QR code");
    capacity = totalCodewords(version) - ECC_PER_BLOCK[version] * BLOCK_COUNT[version];
    countBits = version < 10 ? 8 : 16;
    if (4 + countBits + bytes.length * 8 <= capacity * 8) break;
  }
  const bits = [];
  const append = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  append(0b0100, 4); // Byte mode
  append(bytes.length, countBits);
  for (const byte of bytes) append(byte, 8);
  append(0, Math.min(4, capacity * 8 - bits.length));
  append(0, (8 - (bits.length % 8)) % 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(Number.parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  return { version, data };
}

/** Splits data into blocks, appends ECC to each, and interleaves the result. */
function interleave(version, data) {
  const blockCount = BLOCK_COUNT[version];
  const eccLength = ECC_PER_BLOCK[version];
  const total = totalCodewords(version);
  const shortBlocks = blockCount - (total % blockCount);
  const shortLength = Math.floor(total / blockCount) - eccLength;
  const generator = generatorPolynomial(eccLength);
  const blocks = [];
  let offset = 0;
  for (let i = 0; i < blockCount; i++) {
    const length = shortLength + (i < shortBlocks ? 0 : 1);
    const chunk = data.slice(offset, offset + length);
    offset += length;
    blocks.push({ chunk, ecc: eccCodewords(chunk, generator) });
  }
  const result = [];
  for (let i = 0; i <= shortLength; i++) {
    for (const { chunk } of blocks) if (i < chunk.length) result.push(chunk[i]);
  }
  for (let i = 0; i < eccLength; i++) {
    for (const { ecc } of blocks) result.push(ecc[i]);
  }
  return result;
}

function bchRemainder(value, polynomial, degree) {
  let remainder = value;
  for (let i = 0; i < degree; i++) remainder = (remainder << 1) ^ ((remainder >>> (degree - 1)) * polynomial);
  return remainder;
}

function drawFormat(set, size, mask) {
  const data = (FORMAT_BITS_M << 3) | mask;
  const bits = ((data << 10) | bchRemainder(data, 0x537, 10)) ^ 0x5412;
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true); // Always-dark module
}

function drawFunctionPatterns(set, version, size) {
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  positions.forEach((cx, i) =>
    positions.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }),
  );
  if (version >= 7) {
    const bits = (version << 12) | bchRemainder(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
}

// --- Mask selection -----------------------------------------------------------

function penalty(modules) {
  const size = modules.length;
  let score = 0;
  let dark = 0;
  for (const transposed of [false, true]) {
    for (let a = 0; a < size; a++) {
      let line = "";
      for (let b = 0; b < size; b++) line += (transposed ? modules[b][a] : modules[a][b]) ? "1" : "0";
      for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
      // Finder-like 1:1:3:1:1 with four light modules on either side (the quiet zone counts).
      const padded = `0000${line}0000`;
      score += 40 * [...padded.matchAll(/(?=00001011101|10111010000)/g)].length;
      if (!transposed) dark += line.replaceAll("0", "").length;
    }
  }
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const color = modules[y][x];
      if (color === modules[y][x + 1] && color === modules[y + 1][x] && color === modules[y + 1][x + 1]) score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5);
}

/**
 * Encodes UTF-8 text. Returns `modules[y][x]`, true for dark, without the quiet zone.
 * `mask` forces a mask pattern; by default the one with the lowest penalty is used.
 */
export function encodeQr(text, { mask } = {}) {
  const { version, data } = encodeData(new TextEncoder().encode(text));
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => {
    modules[y][x] = dark;
    reserved[y][x] = true;
  };
  drawFunctionPatterns(set, version, size);
  drawFormat(set, size, 0); // Reserves the area; redrawn for the final mask.

  const codewords = interleave(version, data);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip the vertical timing pattern.
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (reserved[y][x]) continue;
        modules[y][x] = ((codewords[index >>> 3] ?? 0) >>> (7 - (index & 7)) & 1) === 1;
        index++;
      }
    }
  }

  const applyMask = (pattern) => {
    const masked = modules.map((row, y) => row.map((dark, x) => dark !== (!reserved[y][x] && MASKS[pattern](x, y))));
    drawFormat((x, y, dark) => (masked[y][x] = dark), size, pattern);
    return masked;
  };
  if (mask !== undefined) return { version, size, mask, modules: applyMask(mask) };
  let best = null;
  for (let pattern = 0; pattern < MASKS.length; pattern++) {
    const candidate = applyMask(pattern);
    const score = penalty(candidate);
    if (!best || score < best.score) best = { score, mask: pattern, modules: candidate };
  }
  return { version, size, mask: best.mask, modules: best.modules };
}

/**
 * Two modules per character: light modules are drawn, dark ones are the background.
 * `color` pins white on black, so that the code is not inverted in light terminals.
 */
export function renderQr({ size, modules }, { color = false } = {}) {
  const light = (x, y) => !(modules[y]?.[x] ?? false);
  const lines = [];
  for (let y = -QUIET_ZONE; y < size + QUIET_ZONE; y += 2) {
    let line = "";
    for (let x = -QUIET_ZONE; x < size + QUIET_ZONE; x++) {
      const top = light(x, y);
      const bottom = light(x, y + 1);
      line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    lines.push(color ? `\x1b[38;5;231;48;5;16m${line}\x1b[0m` : line);
  }
  return lines.join("\n");
}
