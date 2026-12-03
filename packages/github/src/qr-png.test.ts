import { describe, expect, it } from '@effect/vitest';
import * as QRCode from 'qrcode';
import { encodeQrPng } from './qr-png';

const URL_OF_A_ROUND = 'https://codetinder.dev/rounds/AbCdEf123456';

const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
};

/** The chunks of a PNG, each with whether its stored CRC is right. */
const readChunks = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: { type: string; content: Uint8Array<ArrayBuffer>; isCrcRight: boolean }[] = [];
  for (let offset = 8; offset < png.length; ) {
    const length = view.getUint32(offset);
    const typed = png.slice(offset + 4, offset + 8 + length);
    chunks.push({
      type: new TextDecoder().decode(typed.subarray(0, 4)),
      content: typed.slice(4),
      isCrcRight: view.getUint32(offset + 8 + length) === crc32(typed),
    });
    offset += 12 + length;
  }
  return chunks;
};

const inflate = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(
    await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')),
    ).arrayBuffer(),
  );

describe('encodeQrPng', () => {
  const png = encodeQrPng(URL_OF_A_ROUND);
  const chunks = readChunks(png);

  it('is a PNG of three chunks, each with its CRC', () => {
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(chunks.map(({ type, isCrcRight }) => [type, isCrcRight])).toEqual([
      ['IHDR', true],
      ['IDAT', true],
      ['IEND', true],
    ]);
    expect(chunks[2]?.content).toHaveLength(0);
  });

  it("draws the code's modules eight pixels wide inside a quiet zone of four", async () => {
    const { modules } = QRCode.create(URL_OF_A_ROUND, { errorCorrectionLevel: 'M' });
    const side = (modules.size + 8) * 8;
    const header = new DataView(chunks[0]!.content.buffer);
    expect([header.getUint32(0), header.getUint32(4)]).toEqual([side, side]);
    expect([...chunks[0]!.content.subarray(8)]).toEqual([1, 0, 0, 0, 0]);

    // Inflating checks the zlib header, the stored blocks and the Adler-32 checksum too.
    const pixels = await inflate(chunks[1]!.content);
    const rowBytes = side / 8 + 1;
    expect(pixels).toHaveLength(rowBytes * side);
    const isDark = (row: number, column: number) =>
      pixels[(row + 4) * 8 * rowBytes + 1 + column + 4] === 0x00;
    for (let row = -4; row < modules.size + 4; row++) {
      for (let column = -4; column < modules.size + 4; column++) {
        const isInside = row >= 0 && column >= 0 && row < modules.size && column < modules.size;
        expect(isDark(row, column)).toBe(isInside && modules.get(row, column) === 1);
      }
    }
  });

  it('splits a large image into several stored blocks', async () => {
    const large = readChunks(encodeQrPng(`https://codetinder.dev/${'x'.repeat(2000)}`));
    expect(large[1]!.content.length).toBeGreaterThan(0xffff);
    expect(large.every(({ isCrcRight }) => isCrcRight)).toBe(true);
    await inflate(large[1]!.content);
  });
});
