import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

/** How long Copy reads Copied. */
const COPIED_MS = 2000;

/**
 * A command to run in a terminal, with a button that copies it. Where the two don't fit side by side,
 * the button drops under the command so the command keeps the whole width.
 */
export const CommandStrip = ({ command }: { readonly command: string }) => {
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
      <code className="min-w-0 flex-auto overflow-x-auto py-2 font-mono text-[0.95rem] whitespace-nowrap text-ink max-sm:text-[0.85rem]">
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
