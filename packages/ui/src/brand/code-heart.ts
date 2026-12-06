/**
 * The lines of code that draw the heart, top to bottom: each line's indent and length trace its
 * outline, split into tokens. `[y, x, width, tone]` in a 32-unit box.
 */
export const CODE_HEART_VIEWBOX = '0 0 32 32';
export const CODE_HEART_TOKEN_HEIGHT = 3.4;
export const CODE_HEART_TOKEN_RADIUS = 1.7;
export const CODE_HEART_BLUSH_FILL = '#ff7aa8';
export const CODE_HEART_LIPSTICK_FILL = '#e3092d';

export const CODE_HEART_TOKENS = [
  [3.6, 4.13, 9.75, 'ink'],
  [3.6, 18.12, 9.75, 'blush'],
  [7.88, 1.92, 11.65, 'ink'],
  [7.88, 15.61, 14.47, 'blush'],
  [12.16, 2.81, 6.89, 'ink'],
  [12.16, 11.74, 7.19, 'blush'],
  [12.16, 20.98, 8.21, 'ink'],
  [16.44, 6.24, 9.72, 'ink'],
  [16.44, 18, 7.76, 'blush'],
  [20.72, 11.13, 9.75, 'ink'],
  [25, 14.3, 3.4, 'ink'],
] as const;

export const codeHeartSvgContent = (inkFill: string = CODE_HEART_LIPSTICK_FILL): string =>
  CODE_HEART_TOKENS.map(
    ([y, x, width, tone]) =>
      `<rect x="${x}" y="${y}" width="${width}" height="${CODE_HEART_TOKEN_HEIGHT}" rx="${CODE_HEART_TOKEN_RADIUS}" fill="${tone === 'ink' ? inkFill : CODE_HEART_BLUSH_FILL}"/>`,
  ).join('');
