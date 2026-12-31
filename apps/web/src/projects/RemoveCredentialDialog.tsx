import type { RepoSummary } from '@codetinder/api/github';
import { WIZARD_CONNECT_AGENT_COMMAND } from '@codetinder/core';
import { cn } from '@codetinder/ui';
import { useAtom } from '@effect/atom-react';
import { HeartBreakIcon } from '@phosphor-icons/react';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { useEffect, useState } from 'react';
import { Modal } from '../components/ui/Modal';
import type { ModalControl } from '../components/ui/useModal';
import { clearAgentAuthAtom } from '../state/repos';
import {
  dialogBodyClass,
  dialogChangeTextClass,
  dialogCodeClass,
  dialogConfirmClass,
  dialogErrorClass,
  dialogFootClass,
  dialogGhostClass,
} from './AddProjectDialog';

/** Confirms deleting the repo's stored credential, for when its private key is gone or replaced. */
export const RemoveCredentialDialog = ({
  modal,
  repo,
}: {
  readonly modal: ModalControl;
  readonly repo: RepoSummary;
}) => {
  const [result, clearAgentAuth] = useAtom(clearAgentAuthAtom);
  const [didSubmit, setDidSubmit] = useState(false);
  const isRemoving = result.waiting;
  const isRemoved = didSubmit && AsyncResult.isSuccess(result) && !isRemoving;
  const { onOpenChange } = modal;

  useEffect(() => {
    if (isRemoved) onOpenChange(false);
  }, [isRemoved, onOpenChange]);

  const failure = AsyncResult.builder(result)
    .onErrorTag(
      'UnauthorizedError',
      () => 'Your session expired. Sign in again to remove the credential.',
    )
    .onErrorTag(
      'ForbiddenError',
      () => `You need push access to ${repo.fullName} to remove the credential.`,
    )
    .onErrorTag('NotFoundError', ({ message }) => message)
    .onFailure(() => "Couldn't remove the credential. Try again.")
    .orNull();

  return (
    <Modal {...modal} title="Remove agent credential?" isBusy={isRemoving}>
      <div className={dialogBodyClass}>
        <p className={cn(dialogChangeTextClass, 'mb-4')}>
          Removes the encrypted credential and any pending uploads for {repo.fullName} from
          codetinder.dev. CodeTinder won't run until you reconnect an agent with{' '}
          <code className={dialogCodeClass}>{WIZARD_CONNECT_AGENT_COMMAND}</code>.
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
          className={cn(dialogGhostClass, 'mr-auto whitespace-nowrap')}
          disabled={isRemoving}
          onClick={() => onOpenChange(false)}
        >
          Keep credential
        </button>
        <button
          type="button"
          className={cn(dialogConfirmClass, 'whitespace-nowrap max-sm:px-4')}
          disabled={isRemoving}
          onClick={() => {
            setDidSubmit(true);
            clearAgentAuth({ owner: repo.owner, repo: repo.name });
          }}
        >
          {isRemoving ? 'Removing…' : 'Remove credential'}
          <HeartBreakIcon weight="fill" aria-hidden="true" />
        </button>
      </div>
    </Modal>
  );
};
