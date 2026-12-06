import { encodeQrPng } from '@codetinder/github';
import { CODE_HEART_VIEWBOX, codeHeartSvgContent } from '@codetinder/ui';
import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';
import { ORIGIN, testWorld } from '../../test-support';

// Mirrors packages/qr's SVG rasterizer so we verify the Worker's response decodes cleanly even
// when the center mark's entire bounding box is painted worst-case black.
const decodeQrSvg = (svg: string, occludeMark: 'none' | 'black' = 'none'): string | null => {
  const viewBoxMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  if (viewBoxMatch === null) throw new Error('Missing viewBox in QR SVG');
  const totalSize = Number(viewBoxMatch[1]);
  const pixelsPerModule = 6;
  const width = totalSize * pixelsPerModule;
  const rgba = new Uint8ClampedArray(width * width * 4).fill(255);

  const fillRect = (
    left: number,
    top: number,
    rectWidth: number,
    rectHeight: number,
    channelValue: number,
  ) => {
    const startX = Math.max(0, Math.floor(left * pixelsPerModule));
    const startY = Math.max(0, Math.floor(top * pixelsPerModule));
    const endX = Math.min(width, Math.ceil((left + rectWidth) * pixelsPerModule));
    const endY = Math.min(width, Math.ceil((top + rectHeight) * pixelsPerModule));
    for (let pixelY = startY; pixelY < endY; pixelY++) {
      for (let pixelX = startX; pixelX < endX; pixelX++) {
        const offset = (pixelY * width + pixelX) * 4;
        rgba[offset] = channelValue;
        rgba[offset + 1] = channelValue;
        rgba[offset + 2] = channelValue;
        rgba[offset + 3] = 255;
      }
    }
  };

  const pathMatch = /<path d="([^"]*)"/.exec(svg);
  if (pathMatch === null) throw new Error('Missing module path in QR SVG');
  for (const moduleMatch of pathMatch[1]!.matchAll(/M(\d+),(\d+)h1v1h-1z/g)) {
    fillRect(Number(moduleMatch[1]), Number(moduleMatch[2]), 1, 1, 0);
  }

  if (occludeMark === 'black') {
    const markMatch =
      /<svg[^>]*\bx="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/.exec(svg);
    if (markMatch !== null) {
      fillRect(
        Number(markMatch[1]),
        Number(markMatch[2]),
        Number(markMatch[3]),
        Number(markMatch[4]),
        0,
      );
    }
  }

  return jsQR(rgba, width, width)?.data ?? null;
};

describe('GET /rounds/:id/qr.svg', () => {
  it('serves a self-contained branded SVG QR that decodes to the exact round URL', async () => {
    const world = testWorld();
    const roundId = 'AbCdEf123456';
    const expectedUrl = `${ORIGIN}/rounds/${roundId}`;

    const response = await world.send('GET', `/rounds/${roundId}/qr.svg`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');

    const svg = await response.text();
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 (\d+) \1"/);
    expect(svg).toMatch(/<rect width="(\d+)" height="\1" fill="#ffffff"\/>/);
    expect(svg).toContain('fill="#141b30"');
    expect(svg).toContain(`viewBox="${CODE_HEART_VIEWBOX}"`);
    expect(svg).toContain(codeHeartSvgContent());

    // Self-contained for GitHub Camo's strict CSP: no external URLs, scripts, or CSS variables.
    const svgWithoutXmlns = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
    expect(svgWithoutXmlns).not.toMatch(/https?:\/\//i);
    expect(svg).not.toMatch(/<script/i);
    expect(svg).not.toMatch(/<style/i);
    expect(svg).not.toContain('var(--');
    expect(svg).not.toContain('currentColor');

    expect(decodeQrSvg(svg, 'none')).toBe(expectedUrl);
    expect(decodeQrSvg(svg, 'black')).toBe(expectedUrl);
  });

  it.each(['short', 'AbCdEf1234567', 'AbCdEf12345-'])('returns 404 for invalid id %s', async id => {
    const response = await testWorld().send('GET', `/rounds/${id}/qr.svg`);
    expect(response.status).toBe(404);
  });
});

describe('GET /rounds/:id/qr.png', () => {
  it('stays working for already-posted PR comments', async () => {
    const world = testWorld();
    const response = await world.send('GET', '/rounds/AbCdEf123456/qr.png');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    const png = new Uint8Array(await response.arrayBuffer());
    expect(png).toEqual(encodeQrPng(`${ORIGIN}/rounds/AbCdEf123456`));
  });
});
