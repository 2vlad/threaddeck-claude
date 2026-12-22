import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { MASKS, encodeQr, renderQr } from "../src/qr.mjs";

// Matrices produced by the reference `qrcode` npm package (byte mode, level M, fixed mask).
const REFERENCE = [
  {
    text: "threaddeck://pair?secret=pair_0123456789abcdefghijklmnopqrstuv",
    version: 4,
    mask: 3,
    sha256: "bc390c0b0ce23415ab2c3e8bef6edd82250771bd5c2ad016cd1627df59116e23",
  },
  {
    text: `https://relay.example.com/pair?secret=pair_0123456789abcdefghijklmnopqrstuvwxyz_ABCDEFG&code=123456&host=${"x".repeat(60)}`,
    version: 9,
    mask: 6,
    sha256: "da88ae93f6e413176c23783be62b2f347030ec0c29c6951b3f6f8a400f06b13f",
  },
];

test("matrices are identical to the reference encoder", () => {
  for (const { text, version, mask, sha256 } of REFERENCE) {
    const qr = encodeQr(text, { mask });
    assert.equal(qr.version, version);
    const bits = qr.modules.flat().map(Number).join("");
    assert.equal(createHash("sha256").update(bits).digest("hex"), sha256);
  }
});

// --- Independent decoder for versions 1-9, level M (tables from ISO/IEC 18004) ---

const BLOCKS = {
  // version: [ECC codewords per block, data codewords of each block]
  1: [10, [16]],
  2: [16, [28]],
  3: [26, [44]],
  4: [18, [32, 32]],
  5: [24, [43, 43]],
  6: [16, [27, 27, 27, 27]],
  7: [18, [31, 31, 31, 31]],
  8: [22, [38, 38, 39, 39]],
  9: [22, [36, 36, 36, 37, 37]],
};
const ALIGNMENT = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46] };
const FORMAT_M = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0]; // By mask

const EXP = [1];
for (let i = 1; i < 255; i++) EXP[i] = (EXP[i - 1] << 1) ^ (EXP[i - 1] >= 128 ? 0x11d : 0);
const LOG = Object.fromEntries(EXP.map((value, i) => [value, i]));

function decode(modules) {
  const size = modules.length;
  const version = (size - 17) / 4;
  const dark = (x, y) => (modules[y][x] ? 1 : 0);

  const formatCells = [0, 1, 2, 3, 4, 5].map((i) => [8, i]).concat([[8, 7], [8, 8], [7, 8]]);
  for (let i = 9; i < 15; i++) formatCells.push([14 - i, 8]);
  const mask = FORMAT_M.indexOf(formatCells.reduce((bits, [x, y], i) => bits | (dark(x, y) << i), 0));
  assert.notEqual(mask, -1, "format information is a valid level M codeword");

  const positions = ALIGNMENT[version];
  const last = positions.at(-1);
  const isFunction = (x, y) =>
    x === 6 ||
    y === 6 ||
    (x < 9 && (y < 9 || y >= size - 8)) ||
    (x >= size - 8 && y < 9) ||
    (version >= 7 && ((x < 6 && y >= size - 11) || (y < 6 && x >= size - 11))) ||
    positions.some((cx) =>
      positions.some(
        (cy) =>
          Math.abs(x - cx) <= 2 &&
          Math.abs(y - cy) <= 2 &&
          !((cx === 6 && cy === 6) || (cx === 6 && cy === last) || (cx === last && cy === 6)),
      ),
    );

  const bits = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2, upward = !upward) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (!isFunction(x, y)) bits.push(dark(x, y) ^ (MASKS[mask](x, y) ? 1 : 0));
      }
    }
  }
  const toBytes = (source) =>
    Array.from({ length: source.length >> 3 }, (_, i) => Number.parseInt(source.slice(i * 8, i * 8 + 8).join(""), 2));
  const stream = toBytes(bits).values();

  const [eccLength, lengths] = BLOCKS[version];
  const blocks = lengths.map(() => []);
  for (let i = 0; i < Math.max(...lengths); i++) {
    lengths.forEach((length, b) => i < length && blocks[b].push(stream.next().value));
  }
  for (let i = 0; i < eccLength; i++) blocks.forEach((block) => block.push(stream.next().value));

  for (const block of blocks) {
    for (let power = 0; power < eccLength; power++) {
      const syndrome = block.reduce((acc, byte) => (acc ? EXP[(LOG[acc] + power) % 255] : 0) ^ byte, 0);
      assert.equal(syndrome, 0, "every block is a valid Reed-Solomon codeword");
    }
  }
  const data = blocks.flatMap((block, i) => block.slice(0, lengths[i]));
  const payload = data.flatMap((byte) => [...byte.toString(2).padStart(8, "0")].map(Number));
  assert.equal(payload.slice(0, 4).join(""), "0100", "byte mode");
  const length = data[0] % 16 * 16 + (data[1] >> 4);
  return new TextDecoder().decode(Uint8Array.from(toBytes(payload.slice(12, 12 + length * 8))));
}

test("decoding returns the original text for every mask and version 1-9", () => {
  for (const length of [1, 14, 15, 26, 42, 62, 84, 106, 122, 152, 180]) {
    const text = "threaddeck://pair?secret=Ab_9-".repeat(7).slice(0, length);
    for (let mask = 0; mask < 8; mask++) assert.equal(decode(encodeQr(text, { mask }).modules), text);
    assert.equal(decode(encodeQr(text).modules), text);
  }
  assert.equal(decode(encodeQr("Привет, 🧵").modules), "Привет, 🧵");
});

test("terminal rendering keeps the matrix and a 4-module quiet zone", () => {
  const qr = encodeQr("threaddeck://pair?secret=test");
  const lines = renderQr(qr).split("\n");
  assert.equal(lines.length, Math.ceil((qr.size + 8) / 2));
  assert.ok(lines.every((line) => line.length === qr.size + 8 && /^[ ▀▄█]+$/.test(line)));
  for (let y = -4; y < qr.size + 4; y++) {
    for (let x = -4; x < qr.size + 4; x++) {
      const char = lines[(y + 4) >> 1][x + 4];
      const light = char === "█" || char === ((y + 4) % 2 === 0 ? "▀" : "▄");
      assert.equal(light, !qr.modules[y]?.[x]);
    }
  }
});

test("text beyond the QR capacity is rejected", () => {
  assert.equal(encodeQr("x".repeat(2331)).version, 40);
  assert.throws(() => encodeQr("x".repeat(2332)), RangeError);
});
