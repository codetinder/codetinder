import type { BrowserRoundDetail } from '@codetinder/api/github';
import { useAtomValue } from '@effect/atom-react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import type { ReactNode } from 'react';
import { repoAtom } from '../state/repos';
import { meAtom } from '../state/session';
import { doneFailure } from './doneFailure';
import { roundNoticeActionClass, roundNoticeClass } from './RoundFrame';

/** Something went wrong on the round's page: what, and the one thing to do about it. */
export const RoundAlert = ({ children }: { readonly children: ReactNode }) => (
  <p className={roundNoticeClass} role="alert">
    {children}
  </p>
);

/** Why Done didn't start a learn run, once the repo has been read to see what stands in its way. */
export const DoneAlert = ({
  error,
  repoFullName,
  repoHtmlUrl,
}: Pick<Parameters<typeof doneFailure>[0], 'error'> &
  Pick<BrowserRoundDetail, 'repoFullName' | 'repoHtmlUrl'>) => {
  const [owner = '', name = ''] = repoFullName.split('/');
  const repo = useAtomValue(repoAtom({ owner, repo: name }));
  const me = useAtomValue(meAtom);
  if (AsyncResult.isInitial(repo) || AsyncResult.isInitial(me)) return null;
  const { text, link } = doneFailure({
    error,
    repoFullName,
    repoHtmlUrl,
    repo: AsyncResult.isSuccess(repo) ? repo.value.repo : undefined,
    // The round's page reached it, so only the app's own access can be what is missing.
    isAppGone: Option.getOrUndefined(AsyncResult.error(repo))?._tag === 'NotFoundError',
    appInstallUrl: AsyncResult.isSuccess(me) ? me.value.appInstallUrl : undefined,
  });
  return (
    <RoundAlert>
      {text}
      {link && (
        <a className={roundNoticeActionClass} href={link.href} target="_blank" rel="noreferrer">
          {link.label}
          <ArrowSquareOutIcon aria-hidden="true" />
        </a>
      )}
    </RoundAlert>
  );
};
