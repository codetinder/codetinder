import { cn, pillVariants } from '@codetinder/ui';
import { HeartIcon } from '@phosphor-icons/react';
import type { DoneState } from './doneState';

/** Done, wherever it sits: the bar, the deck's last card, the page after it. */
export const DoneButton = ({
  done: { label, canFinish, hasHeart },
  className,
  onClick,
}: {
  readonly done: DoneState;
  readonly className: string;
  readonly onClick: () => void;
}) => (
  <button
    type="button"
    className={cn(pillVariants(), className)}
    disabled={!canFinish}
    onClick={onClick}
  >
    {label}
    {hasHeart && <HeartIcon weight="fill" aria-hidden="true" />}
  </button>
);
