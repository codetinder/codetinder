import * as QRCode from 'qrcode';

const PIXELS_PER_MODULE = 8;
/** The light border a scanner needs around the code, in modules. */
const QUIET_ZONE = 4;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// One bit a pixel, grayscale, no interlacing.
const PNG_FORMAT = [1, 0, 0, 0, 0];

const ZLIB_HEADER = [0x78, 0x01];
/** The most bytes one stored (uncompressed) deflate block holds. */
const MAX_STORED_BLOCK = 0xffff;
const ADLER_MODULUS = 65_521;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_value, index) =>
  Array.from({ length: 8 }).reduce<number>(
    crc => ((crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1),
    index,
  ),
);

const crc32 = (bytes: Uint8Array): number =>
  (bytes.reduce((crc, byte) => (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8), 0xffffffff) ^
    0xffffffff) >>>
  0;

const adler32 = (bytes: Uint8Array): number => {
  let low = 1;
  let high = 0;
  for (const byte of bytes) {
    low = (low + byte) % ADLER_MODULUS;
    high = (high + low) % ADLER_MODULUS;
  }
  return high * 0x10000 + low;
};

const uint32 = (value: number) => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

const concatBytes = (parts: readonly ArrayLike<number>[]): Uint8Array<ArrayBuffer> => {
  const joined = new Uint8Array(parts.reduce((total, { length }) => total + length, 0));
  parts.reduce((offset, part) => {
    joined.set(part, offset);
    return offset + part.length;
  }, 0);
  return joined;
};

const pngChunk = (type: string, content: ArrayLike<number>) => {
  const typed = concatBytes([new TextEncoder().encode(type), content]);
  return concatBytes([uint32(content.length), typed, uint32(crc32(typed))]);
};

/** `bytes` as a zlib stream of stored blocks: valid, without a compressor. */
const zlibStore = (bytes: Uint8Array) =>
  concatBytes([
    ZLIB_HEADER,
    ...Array.from({ length: Math.ceil(bytes.length / MAX_STORED_BLOCK) }, (_block, index) => {
      const start = index * MAX_STORED_BLOCK;
      const block = bytes.subarray(start, start + MAX_STORED_BLOCK);
      const isFinal = start + block.length === bytes.length;
      const header = new Uint8Array(5);
      const view = new DataView(header.buffer);
      view.setUint8(0, isFinal ? 1 : 0);
      view.setUint16(1, block.length, true);
      view.setUint16(3, ~block.length & 0xffff, true);
      return concatBytes([header, block]);
    }),
    uint32(adler32(bytes)),
  ]);

/**
 * A QR code of `url` as a PNG. Written by hand because `qrcode`'s own PNG renderer needs Node
 * streams, which a Worker's bundle of it leaves out.
 */
export const encodeQrPng = (url: string): Uint8Array<ArrayBuffer> => {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const side = (modules.size + 2 * QUIET_ZONE) * PIXELS_PER_MODULE;

  // A byte is eight pixels, so one module: a row is its modules, a byte each, after its filter byte.
  const isDark = (row: number, column: number) =>
    row >= 0 &&
    column >= 0 &&
    row < modules.size &&
    column < modules.size &&
    modules.get(row, column) === 1;
  const rows = Array.from({ length: modules.size + 2 * QUIET_ZONE }, (_row, rowIndex) =>
    Uint8Array.from({ length: modules.size + 2 * QUIET_ZONE + 1 }, (_byte, byteIndex) => {
      if (byteIndex === 0) return 0;
      return isDark(rowIndex - QUIET_ZONE, byteIndex - 1 - QUIET_ZONE) ? 0x00 : 0xff;
    }),
  );
  const pixels = concatBytes(
    rows.flatMap(row => Array.from({ length: PIXELS_PER_MODULE }, () => row)),
  );

  return concatBytes([
    PNG_SIGNATURE,
    pngChunk('IHDR', [...uint32(side), ...uint32(side), ...PNG_FORMAT]),
    pngChunk('IDAT', zlibStore(pixels)),
    pngChunk('IEND', []),
  ]);
};
