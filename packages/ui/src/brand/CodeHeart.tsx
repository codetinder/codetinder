import {
  CODE_HEART_BLUSH_FILL,
  CODE_HEART_TOKEN_HEIGHT,
  CODE_HEART_TOKEN_RADIUS,
  CODE_HEART_TOKENS,
  CODE_HEART_VIEWBOX,
} from './code-heart';

/** CodeTinder's mark: a heart drawn by lines of code. The darker tokens take `color`. */
export const CodeHeart = ({ className }: { readonly className?: string }) => (
  <svg className={className} viewBox={CODE_HEART_VIEWBOX} aria-hidden="true" focusable="false">
    {CODE_HEART_TOKENS.map(([y, x, width, tone]) => (
      <rect
        key={`${y},${x}`}
        x={x}
        y={y}
        width={width}
        height={CODE_HEART_TOKEN_HEIGHT}
        rx={CODE_HEART_TOKEN_RADIUS}
        fill={tone === 'ink' ? 'currentColor' : CODE_HEART_BLUSH_FILL}
      />
    ))}
  </svg>
);
