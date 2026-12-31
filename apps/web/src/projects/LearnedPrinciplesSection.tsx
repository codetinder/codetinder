import { Collapsible } from '@base-ui/react/collapsible';
import type { RepoPrinciplesView, RepoSetupState } from '@codetinder/api/github';
import {
  AGENT_RULES_SNIPPET,
  groupBySection,
  PRINCIPLES_PATH,
  type Principle,
  type Strength,
} from '@codetinder/core';
import { cn } from '@codetinder/ui';
import heartNameMe from '@codetinder/ui/plates/heart-name-me.webp';
import { ArrowSquareOutIcon, CaretRightIcon, FileTextIcon, HeartIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { InlineCode } from '../components/InlineCode';
import { CommandStrip } from '../components/ui/CommandStrip';
import { collapsibleCaretClass, collapsiblePanelClass } from './AgentSetupSection';
import { sectionTitleClass } from './ProjectsLayout';

/** How many of the chip's three hearts each strength fills. */
const STRENGTH_HEARTS: Record<Strength, number> = { tentative: 1, moderate: 2, strong: 3 };

const noticeTitleClass =
  'font-display text-[1.6rem] leading-[1.1] font-bold text-balance text-candy-red text-shadow-emboss';
const noticeTextClass = 'max-w-[38ch] text-[1.05rem] text-pretty text-ink-soft';
const pathClass = 'font-mono text-[0.9em] [overflow-wrap:anywhere]';

/** A statement as written, its backticked spans in monospace as the markdown shows them. */
const Statement = ({ text }: { readonly text: string }) => (
  <p className="text-[1.15rem] leading-[1.5] text-pretty text-ink">
    {text.split(/(`[^`]+`)/).map((part, index) =>
      part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
        <code key={index} className="rounded-[6px] bg-card-sunk px-[0.3em] font-mono text-[0.88em]">
          {part.slice(1, -1)}
        </code>
      ) : (
        part
      ),
    )}
  </p>
);

/** A principle's strength as a love meter: one heart for tentative, three for strong. */
const StrengthChip = ({ strength }: { readonly strength: Strength }) => (
  <span className="inline-flex items-center gap-[0.45rem] rounded-[8px] border border-petal bg-petal-wash px-[0.55rem] py-[0.15rem] text-[0.9rem] font-semibold text-lipstick">
    <span className="flex gap-[0.1rem]" aria-hidden="true">
      {[1, 2, 3].map(heart => (
        <HeartIcon
          key={heart}
          weight={heart <= STRENGTH_HEARTS[strength] ? 'fill' : 'regular'}
          className={cn(
            'size-[0.95em]',
            heart <= STRENGTH_HEARTS[strength] ? 'text-hot-pink' : 'text-petal',
          )}
        />
      ))}
    </span>
    {strength}
  </span>
);

/** A principle's strength and id, under its statement. */
const PrincipleMeta = ({ id, strength }: { readonly id: string; readonly strength: Strength }) => (
  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
    <StrengthChip strength={strength} />
    <code className="font-mono text-[0.85rem] text-ink-faint">{id}</code>
  </div>
);

/** The doc's sections in its order, General first: each a Card Sunk strip, then its principles. */
const PrincipleSections = ({ principles }: { readonly principles: readonly Principle[] }) =>
  groupBySection(principles).map(({ section, principles }) => (
    <div key={section} className="not-first:border-t not-first:border-rule">
      <h3 className="border-b border-rule bg-card-sunk px-6 py-2 text-[0.95rem] font-semibold text-ink-soft max-sm:px-5">
        {section}
      </h3>
      <ol>
        {principles.map(({ id, strength, statement, exception }) => (
          <li
            key={id}
            className="grid gap-[0.6rem] px-6 py-5 not-first:border-t not-first:border-rule max-sm:px-5"
          >
            <Statement text={statement} />
            <PrincipleMeta id={id} strength={strength} />
            {exception && (
              <div className="mt-1 grid gap-[0.6rem] border-l-2 border-petal pl-4">
                <p className="text-[0.9rem] font-semibold text-ink-soft">Except</p>
                <Statement text={exception.statement} />
                <PrincipleMeta id={exception.id} strength={exception.strength} />
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  ));

/** No taste yet: the "name me" candy waits to be told. */
const NothingLearned = ({ children }: { readonly children: ReactNode }) => (
  <div className="grid justify-items-center gap-3 px-6 py-[clamp(1.75rem,5vw,2.75rem)] text-center">
    <img
      className="w-[clamp(6.5rem,16vw,8.5rem)] animate-float motion-reduce:animate-none"
      src={heartNameMe}
      width={480}
      height={480}
      alt=""
    />
    <h3 className={noticeTitleClass}>Nothing learned yet</h3>
    <p className={noticeTextClass}>{children}</p>
  </div>
);

const LearnedBody = ({
  principles,
  defaultBranch,
  setupState,
}: {
  readonly principles: RepoPrinciplesView;
  readonly defaultBranch: string;
  readonly setupState: RepoSetupState;
}) => {
  if (principles._tag === 'Missing') {
    return (
      <NothingLearned>
        {setupState === 'SetupOpen' ? (
          <>
            Merge the setup PR to add <code className={pathClass}>{PRINCIPLES_PATH}</code> to{' '}
            {defaultBranch}. Each round you swipe updates it.
          </>
        ) : (
          <>
            No <code className={pathClass}>{PRINCIPLES_PATH}</code> on {defaultBranch} yet. Your
            next learned round will create it.
          </>
        )}
      </NothingLearned>
    );
  }
  if (principles._tag === 'Unparseable') {
    return (
      <div className="grid justify-items-center gap-3 px-6 py-[clamp(1.75rem,5vw,2.75rem)] text-center">
        <h3 className={noticeTitleClass}>Can't read this principles file</h3>
        <p className={noticeTextClass}>
          This file isn't in CodeTinder's format, so it can't be shown here. Your next learn run
          will reformat it; until then, view it on GitHub.
        </p>
      </div>
    );
  }
  if (principles._tag === 'Empty' || principles.principles.length === 0) {
    return (
      <NothingLearned>
        Swipe a round on a pull request and what you prefer lands here. Your type, in writing 💘
      </NothingLearned>
    );
  }
  return <PrincipleSections principles={principles.principles} />;
};

/** The rule that points any coding agent at the doc, for places setup didn't reach. */
const AgentRules = () => (
  <Collapsible.Root className="border-t border-rule">
    <Collapsible.Trigger className="group flex min-h-11 w-full cursor-pointer items-center gap-2 px-6 py-2 text-left text-[0.95rem] font-semibold text-ink-soft hover:text-lipstick focus-visible:outline-offset-[-3px] max-sm:px-5">
      <CaretRightIcon className={collapsibleCaretClass} aria-hidden="true" />
      Use in your agent rules
    </Collapsible.Trigger>
    <Collapsible.Panel className={collapsiblePanelClass}>
      <div className="grid gap-3 px-6 pt-1 pb-5 max-sm:px-5">
        <p className="text-[1rem] leading-normal text-pretty text-ink-soft">
          <InlineCode markdown="Add this wherever your coding agents read rules (such as `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, or your style guide)." />
        </p>
        <CommandStrip command={AGENT_RULES_SNIPPET} wrap />
      </div>
    </Collapsible.Panel>
  </Collapsible.Root>
);

/** The doc's strip under the card: its path, and the file on GitHub once there is one. */
const DocFooter = ({ principles }: { readonly principles: RepoPrinciplesView }) => (
  <footer className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-rule bg-card-sunk px-6 py-3 text-[0.95rem] text-ink-soft max-sm:px-5">
    <span className="flex min-w-0 items-center gap-2">
      <FileTextIcon className="size-[1.1em] flex-none" aria-hidden="true" />
      <code className={pathClass}>{PRINCIPLES_PATH}</code>
    </span>
    {principles._tag !== 'Missing' && (
      <a
        className="ml-auto inline-flex items-center gap-[0.35rem] font-semibold text-wine hover:text-lipstick hover:underline hover:underline-offset-[0.2em]"
        href={principles.docUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={`Open ${PRINCIPLES_PATH} on GitHub`}
      >
        Open on GitHub
        <ArrowSquareOutIcon className="flex-none" aria-hidden="true" />
      </a>
    )}
  </footer>
);

/** What CodeTinder has learned in a repo: its principles doc on the default branch. */
export const LearnedPrinciplesSection = ({
  principles,
  defaultBranch,
  setupState,
}: {
  readonly principles: RepoPrinciplesView;
  readonly defaultBranch: string;
  readonly setupState: RepoSetupState;
}) => (
  <section className="mt-[clamp(2.5rem,7vw,4rem)]" aria-labelledby="taste-title">
    <h2 id="taste-title" className={cn(sectionTitleClass, 'mb-[clamp(1rem,3vw,1.5rem)]')}>
      Your taste so far
    </h2>
    <article className="overflow-hidden rounded-[16px] bg-card shadow-lift">
      <LearnedBody principles={principles} defaultBranch={defaultBranch} setupState={setupState} />
      <AgentRules />
      <DocFooter principles={principles} />
    </article>
  </section>
);
