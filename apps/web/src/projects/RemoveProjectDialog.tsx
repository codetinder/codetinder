import type { RepoSummary } from '@codetinder/api/github';
import {
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  WIZARD_COMMAND,
} from '@codetinder/core';
import { cn } from '@codetinder/ui';
import { useAtom } from '@effect/atom-react';
import { HeartBreakIcon } from '@phosphor-icons/react';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { useEffect } from 'react';
import { CommandStrip } from '../components/ui/CommandStrip';
import { Modal } from '../components/ui/Modal';
import type { ModalControl } from '../components/ui/useModal';
import { closeSetupPrAtom } from '../state/repos';
import {
  Change,
  dialogBodyClass,
  dialogChangeTextClass,
  dialogCodeClass,
  dialogConfirmClass,
  dialogErrorClass,
  dialogFootClass,
  dialogGhostClass,
} from './AddProjectDialog';

/**
 * Remove: with nothing merged, closing the setup PR is all of it and done from here. Otherwise the
 * visitor takes the command that opens the removal PR from their own clone.
 */
export const RemoveProjectDialog = ({
  modal,
  repo,
}: {
  readonly modal: ModalControl;
  readonly repo: RepoSummary;
}) => {
  const [result, closeSetupPr] = useAtom(closeSetupPrAtom);
  const isClosing = result.waiting;
  const isClosed = AsyncResult.isSuccess(result) && !isClosing;
  const isSetupOpen = repo.setupState === 'SetupOpen';
  const { onOpenChange } = modal;
  const close = () => closeSetupPr({ owner: repo.owner, repo: repo.name });
  const closeLabel = isClosing ? 'Closing…' : 'Close setup PR';

  useEffect(() => {
    if (isSetupOpen && isClosed) onOpenChange(false);
  }, [isSetupOpen, isClosed, onOpenChange]);

  const failure = AsyncResult.builder(result)
    .onErrorTag(
      'UnauthorizedError',
      () => 'Your session expired. Sign in again to close the setup PR.',
    )
    .onErrorTag(
      'ForbiddenError',
      () => `You need push access to ${repo.fullName} to close the setup PR.`,
    )
    .onErrorTag(['ConflictError', 'NotFoundError'], ({ message }) => message)
    .onFailure(() => "Couldn't close the setup PR because GitHub didn't respond. Try again.")
    .orNull();

  return (
    <Modal
      {...modal}
      title={
        isSetupOpen ? `Remove CodeTinder from ${repo.name}?` : `Remove CodeTinder from ${repo.name}`
      }
      isBusy={isClosing}
    >
      <div className={dialogBodyClass}>
        <ul className="my-4 grid gap-5">
          {isSetupOpen ? (
            <Change title="Closes the setup PR">
              <p className={dialogChangeTextClass}>
                Nothing has been merged to {repo.defaultBranch} yet.
              </p>
            </Change>
          ) : (
            <>
              {repo.setupPrUrl !== undefined && (
                <Change title="A setup PR is still open">
                  <button
                    type="button"
                    className={cn(dialogGhostClass, '-ml-4')}
                    disabled={isClosing || isClosed}
                    onClick={close}
                  >
                    {isClosed ? 'Setup PR closed' : closeLabel}
                  </button>
                </Change>
              )}
              <Change title={`Run in your clone of ${repo.fullName}`}>
                <div className="my-2">
                  <CommandStrip command={WIZARD_COMMAND} />
                </div>
                <p className={dialogChangeTextClass}>
                  Choose <strong className="font-bold text-ink">Remove CodeTinder</strong>. Opens a
                  pull request to delete{' '}
                  <code className={dialogCodeClass}>{CODETINDER_WORKFLOW_PATH}</code> and{' '}
                  <code className={dialogCodeClass}>{PROJECT_CONFIG_PATH}</code>. Keeps{' '}
                  <code className={dialogCodeClass}>{PRINCIPLES_PATH}</code> and{' '}
                  <code className={dialogCodeClass}>AGENTS.md</code>.
                </p>
              </Change>
            </>
          )}
        </ul>
        <p className={dialogChangeTextClass}>
          {isSetupOpen ? (
            <>
              Delete <code className={dialogCodeClass}>{REPO_PRIVATE_KEY_SECRET_NAME}</code> in
              GitHub Secrets to make any stored credential unreadable.
            </>
          ) : (
            <>
              Past rounds stay on codetinder.dev. To disconnect your agent, use Remove credential on
              the repo page or delete{' '}
              <code className={dialogCodeClass}>{REPO_PRIVATE_KEY_SECRET_NAME}</code> in GitHub
              Secrets, and revoke the token with your provider if needed.
            </>
          )}
        </p>
      </div>
      {failure !== null && (
        <p className={cn(dialogErrorClass, 'mx-7 mt-0 mb-4 flex-none max-sm:mx-5')} role="alert">
          {failure}
        </p>
      )}
      <div className={dialogFootClass}>
        {isSetupOpen ? (
          <>
            <button
              type="button"
              className={cn(dialogGhostClass, 'mr-auto whitespace-nowrap')}
              disabled={isClosing}
              onClick={() => onOpenChange(false)}
            >
              Keep setup PR
            </button>
            <button
              type="button"
              className={cn(dialogConfirmClass, 'whitespace-nowrap max-sm:px-4')}
              disabled={isClosing}
              onClick={close}
            >
              {closeLabel}
              <HeartBreakIcon weight="fill" aria-hidden="true" />
            </button>
          </>
        ) : (
          <button
            type="button"
            className={dialogGhostClass}
            disabled={isClosing}
            onClick={() => onOpenChange(false)}
          >
            Close
          </button>
        )}
      </div>
    </Modal>
  );
};
