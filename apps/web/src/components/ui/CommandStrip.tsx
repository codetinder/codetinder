import { cn } from '@codetinder/ui';
import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

/** How long Copy reads Copied. */
const COPIED_MS = 2000;

/**
 * Text to take elsewhere, with a button that copies it. A command stays on one line and scrolls;
 * with `wrap`, a prompt or a rule reads as lines, the button under them. A command that doesn't fit
 * beside the button gets the whole width too.
 */
export const CommandStrip = ({
  command,
  wrap = false,
}: {
  readonly command: string;
  readonly wrap?: boolean;
}) => {
  const [isCopied, setIsCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = window.setTimeout(() => setIsCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [isCopied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setIsCopied(true);
    } catch {
      // The browser refused the clipboard: the command is still there to select.
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-2 rounded-xl border border-petal-soft bg-card py-1 pr-1 pl-4 max-sm:gap-x-1 max-sm:pl-3">
      <code
        className={cn(
          'min-w-0 flex-auto font-mono text-[0.95rem] text-ink max-sm:text-[0.85rem]',
          wrap
            ? 'basis-full pt-3 pr-3 pb-1 leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere] max-sm:pr-2'
            : 'overflow-x-auto py-2 whitespace-nowrap max-sm:overflow-x-visible max-sm:leading-[1.5] max-sm:whitespace-normal max-sm:[overflow-wrap:anywhere]',
        )}
      >
        {command}
      </code>
      <button
        type="button"
        className="ml-auto inline-flex min-h-11 flex-none cursor-pointer items-center gap-[0.4rem] rounded-[0.6rem] px-3 max-sm:px-2 text-[0.95rem] font-semibold text-wine transition-colors duration-[160ms] ease-out hover:bg-petal-wash hover:text-lipstick [&_svg]:size-[1.1em]"
        onClick={copy}
      >
        {isCopied ? (
          <CheckIcon weight="bold" aria-hidden="true" />
        ) : (
          <CopyIcon aria-hidden="true" />
        )}
        <span aria-live="polite">{isCopied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>
  );
};
