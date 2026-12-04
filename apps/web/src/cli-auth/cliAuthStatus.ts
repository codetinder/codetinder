import type { CliAuthRequestDetail } from '@codetinder/api/github';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import type { ApiError } from '../state/client';

/** Where an upload request stands; `settled` when it was decided elsewhere, which way unknown. */
export type CliAuthStatus = CliAuthRequestDetail['status'] | 'settled';

/** Where the request stands, from the last read of it and what came of the visitor's own decision. */
export const cliAuthStatus = ({
  requestStatus,
  decisionResult,
}: {
  readonly requestStatus: CliAuthRequestDetail['status'];
  readonly decisionResult: AsyncResult.AsyncResult<
    { readonly status: 'approved' | 'rejected' },
    ApiError
  >;
}): CliAuthStatus => {
  if (requestStatus !== 'pending') return requestStatus;
  if (AsyncResult.isSuccess(decisionResult)) return decisionResult.value.status;
  const refusal = Option.getOrUndefined(AsyncResult.error(decisionResult));
  if (refusal?._tag !== 'ConflictError' || refusal.reason === 'AppNotInstalled') return 'pending';
  return refusal.reason === 'RequestExpired' ? 'expired' : 'settled';
};
