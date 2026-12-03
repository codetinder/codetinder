import type { ApiError } from '../state/client';

export const NO_ANSWER = "GitHub didn't answer this time. Nothing's lost: try again.";

/** Why the setup PR wasn't opened, and what to do about it. */
export const addFailure = ({
  error,
  fullName,
}: {
  readonly error: ApiError;
  readonly fullName: string;
}): string => {
  switch (error._tag) {
    case 'UnauthorizedError':
      return 'GitHub signed you out. Sign in again, then add the repo.';
    case 'ForbiddenError':
      return `You need push access to ${fullName} to open the setup PR.`;
    case 'ConflictError':
    case 'NotFoundError':
      return `No PR was opened: ${error.message}`;
    default:
      return NO_ANSWER;
  }
};
