import type { RepoSummary } from '@codetinder/api/github';
import {
  AUTH_KEY_SECRET_NAME,
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
} from '@codetinder/core';
import { cn } from '@codetinder/ui';
import { useAtom } from '@effect/atom-react';
import { HeartBreakIcon } from '@phosphor-icons/react';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { useEffect } from 'react';
import { Modal } from '../components/ui/Modal';
import type { ModalControl } from '../components/ui/useModal';
import { createRemovalPrAtom } from '../state/repos';
import {
  Change,
  dialogBodyClass,
  dialogChangeTextClass,
  dialogConfirmClass,
  dialogErrorClass,
  dialogFootClass,
  dialogGhostClass,
} from './AddProjectDialog';

const codeClass = 'font-mono text-[0.9em] [overflow-wrap:anywhere]';

/** Remove: opens the PR that takes CodeTinder off a repo, then closes on the page's new status. */
export const RemoveProjectDialog = ({
  modal,
  repo,
}: {
  readonly modal: ModalControl;
  readonly repo: RepoSummary;
}) => {
  const [result, remove] = useAtom(createRemovalPrAtom);
  const isRemoving = result.waiting;
  const isRemoved = AsyncResult.isSuccess(result) && !isRemoving;
  const { onOpenChange } = modal;

  useEffect(() => {
    if (isRemoved) onOpenChange(false);
  }, [isRemoved, onOpenChange]);

  const failure = AsyncResult.builder(result)
    .onErrorTag('UnauthorizedError', () => 'GitHub signed you out. Sign in again, then remove it.')
    .onErrorTag(
      'ForbiddenError',
      () => `You need push access to ${repo.fullName} to remove CodeTinder.`,
    )
    .onErrorTag(['ConflictError', 'NotFoundError'], ({ message }) => `No PR was opened: ${message}`)
    .onFailure(() => "GitHub didn't answer this time. Press Remove to try again.")
    .orNull();

  return (
    <Modal {...modal} title={`Remove CodeTinder from ${repo.name}?`} isBusy={isRemoving}>
      <div className={dialogBodyClass}>
        <ul className="my-4 grid gap-5">
          {repo.setupState === 'SetupOpen' ? (
            <Change title="Closes the setup PR">
              <p className={dialogChangeTextClass}>
                Nothing has been merged to {repo.defaultBranch} yet, so closing the setup PR takes
                CodeTinder right off this repo.
              </p>
            </Change>
          ) : (
            <>
              {repo.setupPrUrl !== undefined && (
                <Change title="Closes the setup PR">
                  <p className={dialogChangeTextClass}>Nothing is left waiting to be merged.</p>
                </Change>
              )}
              <Change title="Opens “Remove CodeTinder 💔”">
                <p className={dialogChangeTextClass}>
                  A pull request that deletes{' '}
                  <code className={codeClass}>{CODETINDER_WORKFLOW_PATH}</code> and{' '}
                  <code className={codeClass}>{PROJECT_CONFIG_PATH}</code>. Merging it stops new
                  rounds. Your <code className={codeClass}>{PRINCIPLES_PATH}</code> and{' '}
                  <code className={codeClass}>AGENTS.md</code> stay for you to keep or delete.
                </p>
              </Change>
            </>
          )}
        </ul>
        <p className={dialogChangeTextClass}>
          Your past rounds and encrypted agent credential stay on codetinder.dev. Delete{' '}
          <code className={codeClass}>{AUTH_KEY_SECRET_NAME}</code> from GitHub Secrets and the
          credential can't be read again. You can also uninstall the GitHub App.
        </p>
      </div>
      {failure !== null && (
        <p className={cn(dialogErrorClass, 'mx-7 mt-0 mb-4 flex-none max-sm:mx-5')} role="alert">
          {failure}
        </p>
      )}
      <div className={dialogFootClass}>
        <button
          type="button"
          className={cn(dialogGhostClass, 'mr-auto')}
          disabled={isRemoving}
          onClick={() => onOpenChange(false)}
        >
          Keep CodeTinder
        </button>
        <button
          type="button"
          className={dialogConfirmClass}
          disabled={isRemoving}
          onClick={() => remove({ owner: repo.owner, repo: repo.name })}
        >
          {isRemoving ? 'Removing…' : 'Remove'}
          <HeartBreakIcon weight="fill" aria-hidden="true" />
        </button>
      </div>
    </Modal>
  );
};
