import {
  BrowserRoundDetailSchema,
  type RepoSummary,
  RepoSummarySchema,
} from '@codetinder/api/github';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import * as Schema from 'effect/Schema';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const SHA = Schema.decodeUnknownSync(BrowserRoundDetailSchema.fields.headSha)(
  '0123456789abcdef0123456789abcdef01234567',
);

/** Renders a component that contains TanStack Router `<Link>`s in Node tests. */
export const renderWithRouter = async (element: ReactElement): Promise<string> => {
  const rootRoute = createRootRoute({ component: () => element });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: '/' });
  const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$owner/$repo',
  });
  const roundRoute = createRoute({ getParentRoute: () => rootRoute, path: '/rounds/$id' });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, projectRoute, roundRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
};

/** `octo/shop` as the API describes it, set up and the visitor's to manage unless told otherwise. */
export const makeRepo = (fields: Partial<RepoSummary> = {}): RepoSummary =>
  Schema.decodeUnknownSync(RepoSummarySchema)({
    id: 'gh:1',
    owner: 'octo',
    name: 'shop',
    fullName: 'octo/shop',
    htmlUrl: 'https://github.com/octo/shop',
    defaultBranch: 'main',
    isPrivate: false,
    canManage: true,
    setupState: 'Ready',
    ...fields,
  });

const makeCard = (id: string) => ({
  id,
  operation: 'Rename Variable',
  change: 'Renames `t` to `todo`.',
  principle: { id: 'descriptive-names', statement: 'Name a variable for what it holds.' },
  stance: 'supports',
  kind: 'explore',
  after: `const count = (todos) => todos.filter(todo => todo.${id}).length;`,
});

/** A round of three cards on `octo/shop#42`, as the API answers it on the wire. */
const wireRound = {
  id: 'AAAAbbbb1234',
  projectId: 'gh:1',
  repoFullName: 'octo/shop',
  repoHtmlUrl: 'https://github.com/octo/shop',
  prNumber: 42,
  prUrl: 'https://github.com/octo/shop/pull/42',
  headSha: SHA,
  round: {
    version: 2,
    reason: 'It counts todos in one line.',
    imports: [],
    target: {
      file: 'src/todos.ts',
      symbol: 'count',
      text: 'const count = (todos) => todos.filter(t => t.done).length;',
    },
    context: [{ file: 'src/types.ts', symbol: 'Todo', text: 'type Todo = { done: boolean };' }],
    cards: ['c1', 'c2', 'c3'].map(makeCard),
  },
  myVerdicts: {},
  canSwipe: true,
  learn: { _tag: 'NotLearned' },
  createdAt: '2026-12-03T10:00:00.000Z',
};

export const makeRound = (fields: Partial<Record<keyof typeof wireRound, unknown>> = {}) =>
  Schema.decodeUnknownSync(BrowserRoundDetailSchema)({ ...wireRound, ...fields });
