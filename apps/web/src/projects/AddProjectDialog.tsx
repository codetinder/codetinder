import { Collapsible } from '@base-ui/react/collapsible';
import { Combobox } from '@base-ui/react/combobox';
import type { RepoSummary, SetupPlanSuccess } from '@codetinder/api/github';
import { cn, pillVariants } from '@codetinder/ui';
import { useAtom, useAtomRefresh, useAtomValue } from '@effect/atom-react';
import {
  ArrowSquareOutIcon,
  CaretRightIcon,
  HeartIcon,
  MagnifyingGlassIcon,
} from '@phosphor-icons/react';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import { InlineCode } from '../components/InlineCode';
import { Modal } from '../components/ui/Modal';
import type { ModalControl } from '../components/ui/useModal';
import { createSetupPrAtom, type RepoName, setupPlanAtom } from '../state/repos';
import { addFailure, NO_ANSWER } from './addFailure';
import { MatchMoment } from './MatchMoment';
import { quietLinkClass } from './ProjectsLayout';

// The step-two look, shared with RemoveProjectDialog so the two dialogs read alike.
export const dialogBodyClass =
  'min-h-0 flex-1 overflow-auto overscroll-contain px-7 pt-5 pb-2 max-sm:px-5';
export const dialogChangeTextClass =
  'mt-[0.2rem] text-[1rem] leading-normal text-pretty text-ink-soft';
export const dialogErrorClass =
  'mt-4 rounded-xl bg-petal-wash px-4 py-3 text-[0.95rem] leading-[1.45] font-semibold text-wine';
export const dialogFootClass =
  'flex flex-none items-center justify-end gap-3 border-t border-rule px-7 pt-4 pb-6 max-sm:px-5 max-sm:pb-5';
export const dialogConfirmClass = cn(
  pillVariants(),
  'px-7 py-[0.85rem] text-[1.05rem] max-sm:flex-1 max-sm:justify-center',
);
// The step's secondary button: a Wine text link, not a pill.
export const dialogGhostClass =
  'cursor-pointer rounded-pill px-4 py-[0.7rem] font-semibold text-wine not-disabled:hover:underline not-disabled:hover:underline-offset-[0.2em] disabled:cursor-default disabled:opacity-50';

/** Every word of the query appears in the repo's full name. */
const matchesQuery = ({ fullName }: RepoSummary, query: string) =>
  query
    .toLowerCase()
    .split(/\s+/)
    .every(word => fullName.toLowerCase().includes(word));

/** Where the visitor gives CodeTinder more repos: the app's installation on GitHub. */
const AppAccessLink = ({
  href,
  children,
}: {
  readonly href: string;
  readonly children: string;
}) => (
  <a
    className={cn(quietLinkClass, 'justify-self-start text-[0.95rem]')}
    href={href}
    target="_blank"
    rel="noreferrer"
  >
    {children}
    <ArrowSquareOutIcon aria-hidden="true" />
  </a>
);

/** Step one: find the repo among those without CodeTinder, by typing, arrows and Enter. */
const PickRepo = ({
  repos,
  appInstallUrl,
  inputRef,
  onPick,
}: {
  readonly repos: readonly RepoSummary[];
  readonly appInstallUrl: string;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onPick: (repo: RepoSummary) => void;
}) => {
  if (repos.length === 0) {
    return (
      <div className="grid gap-4 px-7 pt-5 pb-7 max-sm:px-5">
        <p className="text-[1.05rem] text-ink-soft">
          Every repo CodeTinder can see already has a match. Smitten, all of them.
        </p>
        <AppAccessLink href={appInstallUrl}>Add more repos on GitHub</AppAccessLink>
      </div>
    );
  }
  // Addable repos first, then the ones the visitor can't add, disabled, each with its reason.
  const addable = repos.filter(({ canManage }) => canManage);
  const blocked = repos.filter(({ canManage }) => !canManage);
  // Search, then the list scrolling under it.
  return (
    <div className="flex flex-1 flex-col gap-4 min-h-0 px-7 pt-5 pb-7 max-sm:px-5">
      <Combobox.Root
        inline
        open
        autoHighlight
        items={[...addable, ...blocked]}
        filter={matchesQuery}
        itemToStringLabel={({ name }: RepoSummary) => name}
        isItemEqualToValue={(item: RepoSummary, value: RepoSummary) => item.id === value.id}
        onValueChange={(repo: RepoSummary | null) => {
          if (repo?.canManage) onPick(repo);
        }}
      >
        <Combobox.InputGroup className="flex flex-none items-center gap-[0.6rem] rounded-[0.9rem] border-2 border-petal-soft px-4 text-ink-faint [transition:border-color_160ms_var(--ease-out)] focus-within:border-hot-pink">
          <MagnifyingGlassIcon className="size-[1.15rem] flex-none" aria-hidden="true" />
          <Combobox.Input
            ref={inputRef}
            className="min-w-0 flex-1 py-[0.8rem] text-[1.05rem] text-ink outline-none placeholder:text-ink-faint"
            placeholder="Search your repos"
            aria-label="Search your repos"
          />
        </Combobox.InputGroup>
        <Combobox.Empty className="py-2 text-[1.05rem] text-ink-soft empty:hidden">
          No repo matches that.
        </Combobox.Empty>
        {addable.length === 0 && (
          <p className="text-[1.05rem] text-ink-soft">
            None of these can take CodeTinder yet. Each one says why.
          </p>
        )}
        <Combobox.List className="-mx-3 min-h-0 overflow-auto overscroll-contain">
          {(repo: RepoSummary) => (
            <Combobox.Item
              key={repo.id}
              value={repo}
              disabled={!repo.canManage}
              className="group flex cursor-pointer items-center gap-4 rounded-[0.9rem] p-3 text-ink outline-none [transition:background-color_160ms_var(--ease-out)] data-[disabled]:cursor-default data-[highlighted]:not-data-[disabled]:bg-petal-wash"
            >
              <span className="grid min-w-0 flex-1 gap-[0.1rem]">
                <span className="text-[1.05rem] font-bold group-data-[disabled]:text-ink-faint">
                  {repo.name}
                </span>
                {/* A reason wraps: cut short, it hides the part that says what to do. */}
                <span
                  className={cn(
                    'text-[0.9rem] text-ink-faint',
                    repo.canManage ? 'truncate' : 'text-pretty',
                  )}
                >
                  {repo.canManage
                    ? repo.fullName
                    : 'Read-only access: you need push access to add CodeTinder'}
                </span>
              </span>
              <CaretRightIcon
                className="size-[1.15rem] flex-none text-petal [transition:translate_200ms_var(--ease-spring)] group-data-[disabled]:invisible group-data-[highlighted]:translate-x-[0.2rem] group-data-[highlighted]:text-lipstick"
                aria-hidden="true"
              />
            </Combobox.Item>
          )}
        </Combobox.List>
      </Combobox.Root>
      <AppAccessLink href={appInstallUrl}>Don't see a repo? Manage access on GitHub</AppAccessLink>
    </div>
  );
};

/**
 * The files the setup PR adds or updates, each opening to show exactly what it adds: a new file
 * whole, the section it appends to an existing one. Then any file it leaves, and why.
 */
const SetupFiles = ({ owner, repo }: RepoName) => {
  const plan = useAtomValue(setupPlanAtom({ owner, repo }));
  const refresh = useAtomRefresh(setupPlanAtom({ owner, repo }));
  return (
    AsyncResult.builder(plan)
      .onInitial(() => (
        <p className="mt-3 text-[0.95rem] text-ink-faint">Reading the repo's files…</p>
      ))
      .onSuccess(({ files, untouched, notices }) => (
        <>
          <ul className="mt-3 grid gap-[0.4rem]">
            {files.map(file => (
              <li key={file.path} className="min-w-0">
                <Collapsible.Root className="rounded-xl bg-card-sunk">
                  <Collapsible.Trigger className="group flex w-full cursor-pointer items-center gap-2 rounded-xl px-[0.8rem] py-[0.6rem] text-left">
                    <CaretRightIcon
                      className="size-4 flex-none text-ink-faint [transition:rotate_220ms_var(--ease-spring)] group-data-[panel-open]:rotate-90"
                      aria-hidden="true"
                    />
                    <code className="truncate font-mono text-[0.9rem] text-ink [transition:color_160ms_var(--ease-out)] group-hover:text-lipstick">
                      {file.path}
                    </code>
                    {file.action === 'update' && (
                      <span className="ml-auto flex-none text-[0.85rem] text-ink-faint">
                        {file.summary}
                      </span>
                    )}
                  </Collapsible.Trigger>
                  <Collapsible.Panel className="h-[var(--collapsible-panel-height)] overflow-hidden [transition:height_220ms_var(--ease-out)] data-[ending-style]:h-0 data-[starting-style]:h-0">
                    <pre className="overflow-x-auto pt-1 pr-4 pb-4 pl-[2.3rem] font-mono text-[0.8rem] leading-[1.6] text-ink">
                      {file.action === 'update' ? file.added : file.content}
                    </pre>
                  </Collapsible.Panel>
                </Collapsible.Root>
              </li>
            ))}
          </ul>
          {untouched.map(({ path, reason }) => (
            <p key={path} className="mt-2 text-[0.9rem] text-ink-faint">
              <code className="font-mono text-ink">{path}</code> isn't updated: {reason}.
            </p>
          ))}
          {notices.map(notice => (
            <p key={notice} className="mt-2 text-[0.9rem] text-ink-faint">
              <InlineCode markdown={notice} />
            </p>
          ))}
        </>
      ))
      // Why there is nothing to read: an empty repo, say.
      .onErrorTag('NotFoundError', ({ message }) => (
        <p className={dialogErrorClass} role="alert">
          {message}
        </p>
      ))
      .onFailure(() => (
        <p className={dialogErrorClass} role="alert">
          Couldn't read the repo's files.{' '}
          <button
            type="button"
            className="cursor-pointer text-lipstick underline underline-offset-[0.2em]"
            onClick={refresh}
          >
            Try again
          </button>
        </p>
      ))
      .render()
  );
};

/** One change a dialog's step will make: a heart, a bold title and what it means. */
export const Change = ({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) => (
  <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-[0.85rem]">
    <HeartIcon className="mt-[0.15rem] size-5 text-lipstick" weight="fill" aria-hidden="true" />
    <div>
      <p className="text-[1.1rem] font-bold">{title}</p>
      {children}
    </div>
  </li>
);

/** Step two's buttons: the PR opens from the very commit the files above were read at. */
const ConfirmAdd = ({
  owner,
  repo,
  isAdding,
  onBack,
  onAdd,
}: RepoName & {
  readonly isAdding: boolean;
  readonly onBack: () => void;
  readonly onAdd: (baseSha: SetupPlanSuccess['baseSha']) => void;
}) => {
  const plan = AsyncResult.getOrElse(useAtomValue(setupPlanAtom({ owner, repo })), () => undefined);
  return (
    <div className={dialogFootClass}>
      <button
        type="button"
        className={cn(dialogGhostClass, 'mr-auto')}
        disabled={isAdding}
        onClick={onBack}
      >
        Back
      </button>
      <button
        type="button"
        className={dialogConfirmClass}
        disabled={isAdding || plan === undefined}
        onClick={() => plan && onAdd(plan.baseSha)}
      >
        {isAdding ? 'Adding…' : 'Add to repo'}
        <HeartIcon weight="fill" aria-hidden="true" />
      </button>
    </div>
  );
};

/** Add a repo: pick one without CodeTinder, read what will change, add it, celebrate. */
export const AddProjectDialog = ({
  modal,
  repos,
  appInstallUrl,
}: {
  readonly modal: ModalControl;
  readonly repos: readonly RepoSummary[];
  readonly appInstallUrl: string;
}) => {
  const [pickedId, setPickedId] = useState<RepoSummary['id'] | null>(null);
  const [result, add] = useAtom(createSetupPrAtom);
  const searchRef = useRef<HTMLInputElement>(null);
  const picked = repos.find(({ id }) => id === pickedId);
  const isAdding = result.waiting;
  const pick = (id: RepoSummary['id'] | null) => {
    add(Atom.Reset);
    setPickedId(id);
  };

  if (picked === undefined) {
    return (
      <Modal {...modal} title="Add a repo" initialFocus={searchRef}>
        <PickRepo
          repos={repos.filter(({ setupState }) => setupState === 'NotAdded')}
          appInstallUrl={appInstallUrl}
          inputRef={searchRef}
          onPick={({ id }) => pick(id)}
        />
      </Modal>
    );
  }

  if (AsyncResult.isSuccess(result) && !isAdding) {
    return (
      <Modal {...modal} label={`CodeTinder added to ${picked.name}`}>
        <MatchMoment
          repoName={picked.name}
          setupPrUrl={result.value.pullRequestUrl}
          onDone={() => modal.onOpenChange(false)}
        />
      </Modal>
    );
  }

  const name = { owner: picked.owner, repo: picked.name };
  const failure = AsyncResult.builder(result)
    .onError(error => addFailure({ error, fullName: picked.fullName }))
    .onFailure(() => NO_ANSWER)
    .orNull();

  return (
    <Modal {...modal} title={`Add CodeTinder to ${picked.name}?`} isBusy={isAdding}>
      {/* Step two: what will change, then the buttons. */}
      <div className={dialogBodyClass}>
        <ul className="my-4 grid gap-5">
          <Change title="Opens a pull request, “Add CodeTinder 💘”">
            <p className={dialogChangeTextClass}>
              Nothing runs until you merge it and connect a coding agent. Its install and test
              commands are guesses, so give them a look. It adds:
            </p>
            <SetupFiles {...name} />
          </Change>
        </ul>
      </div>
      {failure !== null && (
        <p className={cn(dialogErrorClass, 'mx-7 mt-0 mb-4 flex-none max-sm:mx-5')} role="alert">
          {failure}
        </p>
      )}
      <ConfirmAdd
        {...name}
        isAdding={isAdding}
        onBack={() => pick(null)}
        onAdd={baseSha => add({ ...name, baseSha })}
      />
    </Modal>
  );
};
