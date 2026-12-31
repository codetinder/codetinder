import type { WrittenRuleUpdate } from './agent-instructions';
import { code, fence } from './fence';
import { REST_ROUNDS } from './freshness';
import { WIZARD_COMMAND, WIZARD_CONNECT_AGENT_COMMAND } from './github-setup';
import type { PrincipleChange, PrinciplesUpdate, RewriteOutcome } from './learn';
import type { SkippedOperation } from './learn-operations';
import { defuse, plain } from './notes';
import { PRINCIPLES_PATH, type Rule, rulesOf } from './principles';
import type { ProjectConfig } from './project-config';
import type { Round } from './round';
import type { EnvironmentFailure } from './sandbox-diagnosis';
import { tallyVerdicts, type Verdicts } from './swipes';
import { oneLine } from './verify';

export const PR_COMMENT_MARKER = '<!-- codetinder:pr -->';
export const CODETINDER_COMMENT_MARKER_PREFIX = '<!-- codetinder:';

const formatSentence = (rawSentence: string): string => {
  const trimmed = rawSentence.trim();
  const capitalized = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capitalized) ? capitalized : `${capitalized}.`;
};

const formatClause = (rawClause: string): string => {
  const withoutTrailingPunctuation = rawClause.trim().replace(/[.!?…]+$/u, '');
  return /^[A-Z][a-z]/u.test(withoutTrailingPunctuation)
    ? withoutTrailingPunctuation.charAt(0).toLowerCase() + withoutTrailingPunctuation.slice(1)
    : withoutTrailingPunctuation;
};

export const roundNoteTone = (commentBody: string): ProjectConfig['tone'] => {
  const heading = commentBody
    .split('\n')
    .slice(1)
    .find(line => line.trim() !== '');
  return heading?.startsWith('💘') === true || heading?.startsWith('💔') === true
    ? 'mischievous'
    : 'plain';
};

// GitHub does not parse @mentions or links inside inline code spans; `code()` guarantees backticks
// cannot escape the span, while avoiding zero-width spaces that break copy-pasting `@scope/pkg`.
const renderTestCommand = (testCommand: string | undefined): string | undefined => {
  if (testCommand === undefined) return undefined;
  const singleLine = testCommand.replaceAll(/[\r\n]+/gu, ' ').trim();
  return singleLine === '' ? undefined : code(singleLine);
};

export const githubRoundNote = ({
  tone,
  round,
  url,
  isFresh,
  eligibleCards,
  testCommand,
}: {
  readonly tone: ProjectConfig['tone'];
  readonly round: Pick<Round, 'target' | 'reason' | 'cards'>;
  readonly url: string;
  readonly isFresh: boolean;
  readonly eligibleCards?: number;
  readonly testCommand?: string;
}): string => {
  const symbol = code(round.target.symbol);
  const file = code(round.target.file);
  const count = round.cards.length;
  const reason = formatSentence(plain(round.reason));
  const qr = `<img src="${url}/qr.svg" alt="QR code: scan to swipe on your phone" width="140" height="140" />`;
  const command = code('@codetinder round');
  const renderedCommand = renderTestCommand(testCommand);
  const freshness =
    eligibleCards === undefined
      ? ''
      : `${eligibleCards} of these ${count} cards test questions not covered in your last ${REST_ROUNDS} rounds.`;

  if (tone === 'mischievous') {
    const mischievousFreshness = freshness === '' ? '' : ` Fresh faces: ${freshness}`;
    const sanityCheck =
      renderedCommand === undefined
        ? 'no targeted tests ran'
        : `sanity-checked with ${renderedCommand}`;
    return `${PR_COMMENT_MARKER}
💘 **${isFresh ? 'Fresh round: ' : ''}${symbol} caught my eye** · ${file}

${reason} So I tried ${count} little changes on it, one per card; each one's meant to behave just like yours (${sanityCheck}).${mischievousFreshness} Like the ones you prefer, and show me your type:

**[Swipe on the round →](${url})**

Prefer to swipe on your phone? Scan me 📱💘

${qr}

Press **Done** when you finish and I'll learn from your swipes, then propose this PR rewritten your way. Your repo's CI has the final say. Not your type? Comment ${command} for fresh cards.`;
  }

  const plainFreshness = freshness === '' ? '' : ` ${freshness}`;
  const sanityCheck =
    renderedCommand === undefined
      ? 'no targeted tests ran'
      : `sanity-checked with ${renderedCommand}`;
  return `${PR_COMMENT_MARKER}
**CodeTinder ${isFresh ? 'fresh round' : 'round'}: ${symbol}** · ${file}

${reason} CodeTinder made ${count} cards, each one small change to this function, meant to preserve behaviour (${sanityCheck}).${plainFreshness} Like a card if you prefer the change, dislike it if you prefer the original.

**[Swipe on the round →](${url})**

Or scan to open it on your phone:

${qr}

After swiping, press **Done**: CodeTinder learns from the swipes and proposes a rewrite of this pull request in that style, leaving full verification to your repository's CI. For a fresh round on the latest commit, comment ${command}.`;
};

const URL_CREDENTIALS = /(\/\/)[^\s/@]+:[^\s/@]*@/g;

const outputDetails = (outputTail: string): string =>
  outputTail.trim() === ''
    ? ''
    : `\n\n<details><summary>Output</summary>\n\n${fence(defuse(outputTail.replaceAll(URL_CREDENTIALS, '$1***@')))}\n\n</details>`;

// Known wizard recovery commands stay copy-pasteable inside inline code spans (GitHub ignores
// `@mentions` there), while every surrounding segment is still flattened and defused.
const TRUSTED_INLINE_COMMANDS = [WIZARD_CONNECT_AGENT_COMMAND, WIZARD_COMMAND] as const;
const TRUSTED_COMMAND_PATTERN = new RegExp(
  `(${TRUSTED_INLINE_COMMANDS.map(cmd => `\`${cmd.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``).join('|')})`,
  'g',
);

const plainWithTrustedCommands = (text: string): string =>
  oneLine(text)
    .split(TRUSTED_COMMAND_PATTERN)
    .map((part, index) => (index % 2 === 1 ? code(part.slice(1, -1)) : defuse(part)))
    .join('');

export const githubSkippedNote = ({
  tone,
  reason,
  environment,
  canRetry = true,
}: {
  readonly tone: ProjectConfig['tone'];
  readonly reason: string;
  readonly environment?: EnvironmentFailure;
  readonly canRetry?: boolean;
}): string => {
  const formattedReason = formatSentence(plainWithTrustedCommands(reason));
  const commandLine =
    environment?.command !== undefined && environment.exitCode !== undefined
      ? `\n\nIt ran ${code(environment.command)} and exited with code ${environment.exitCode}.`
      : '';
  const tail = environment !== undefined ? outputDetails(environment.outputTail) : '';

  if (tone === 'mischievous') {
    const footer = canRetry
      ? `Nothing on this pull request changed. Comment ${code('@codetinder round')} once it's ready, or I'll try again on your next PR.`
      : 'Nothing on this pull request changed.';
    return `${PR_COMMENT_MARKER}
💔 **No round this time**

${formattedReason}${commandLine}${tail}

${footer}`;
  }

  const footer = canRetry
    ? `Nothing on this pull request was changed. Comment ${code('@codetinder round')} when ready to retry.`
    : 'Nothing on this pull request was changed.';
  return `${PR_COMMENT_MARKER}
**CodeTinder skipped this pull request**

${formattedReason}${commandLine}${tail}

${footer}`;
};

const principleLine = ({ id, section, strength, statement, parentId }: Rule): string => {
  const labels = [
    strength,
    ...(section === 'General' ? [] : [section]),
    ...(parentId === undefined ? [] : [`exception to ${code(parentId)}`]),
  ];
  return `${code(id)} (${labels.join(', ')}): ${plain(statement)}`;
};

const changeLine = (change: PrincipleChange): string => {
  if (change._tag === 'Narrowed') {
    const { principle, exception } = change;
    return `- **Narrowed** ${principleLine(principle)} Except ${code(exception.id)} (${exception.strength}): ${plain(exception.statement)}`;
  }
  const { _tag, principle } = change;
  return `- **${_tag === 'Moved' ? `Moved to ${principle.section}` : _tag}** ${principleLine(principle)}`;
};

const principlesSection = (tone: ProjectConfig['tone'], principles: PrinciplesUpdate): string => {
  if (principles._tag === 'Converted') {
    const lines = rulesOf(principles.principles)
      .map(rule => `- ${principleLine(rule)}`)
      .join('\n');
    return tone === 'mischievous'
      ? `Your ${code(PRINCIPLES_PATH)} had wandered out of format, so I put it back, kept every rule, and added what your swipes taught me:\n\n${lines}`
      : `Converted ${code(PRINCIPLES_PATH)} back into CodeTinder's format and updated it from the swipes:\n\n${lines}`;
  }
  if (principles.changes.length === 0) {
    return tone === 'mischievous'
      ? 'Your swipes confirmed the principles you already had, so nothing new there.'
      : 'The swipes confirmed the current principles; none changed.';
  }
  const lines = principles.changes.map(changeLine).join('\n');
  return tone === 'mischievous' ? `What I learned:\n\n${lines}` : `Principles:\n\n${lines}`;
};

const skippedOpsSection = (
  tone: ProjectConfig['tone'],
  skipped: readonly SkippedOperation[],
): string => {
  if (skipped.length === 0) return '';
  const lines = skipped
    .map(({ operation, reason }) => `- ${operation.op} ${code(operation.id)}: ${plain(reason)}`)
    .join('\n');
  return tone === 'mischievous'
    ? `A few ideas didn't make the cut:\n\n${lines}`
    : `Not applied:\n\n${lines}`;
};

const writtenRuleLines = (updates: readonly WrittenRuleUpdate[]): string => {
  if (updates.length === 0) return '';
  const lines = updates.map(update => {
    const file = code(update.edit.path);
    const principle = code(update.edit.principleId);
    if (update._tag === 'Skipped') {
      return `- Couldn't update ${file} (${plain(update.reason)}): contradicts ${principle}.`;
    }
    return `- Updated ${file} to stay aligned with ${principle}.`;
  });
  return `Written guides:\n\n${lines.join('\n')}`;
};

const rewriteSection = (tone: ProjectConfig['tone'], rewrite: RewriteOutcome): string => {
  if (rewrite._tag === 'Applied') {
    const fileList = rewrite.files.map(code).join(', ');
    const renderedCommand = renderTestCommand(rewrite.testCommand);
    if (tone === 'mischievous') {
      const clause = formatClause(plain(rewrite.summary));
      const detail = clause === '' ? '' : ` (${clause})`;
      const verification =
        renderedCommand === undefined
          ? "No targeted tests ran. Let your repo's CI check it, and fix or hand off any failing check to your agent."
          : `Sanity-checked with ${renderedCommand}. Your repo's CI has the final say.`;
      return `Rewrote ${fileList} to match${detail}. ${verification}`;
    }
    const verification =
      renderedCommand === undefined
        ? "No targeted tests ran. Rely on your repository's CI, and fix any failing check directly or with your coding agent."
        : `Sanity-checked with ${renderedCommand}; your repository's CI runs the full checks.`;
    return `Rewrote ${fileList}: ${formatSentence(plain(rewrite.summary))} ${verification}`;
  }
  if (rewrite._tag === 'Unchanged') {
    return tone === 'mischievous'
      ? 'Your changed code already fits your principles. Nothing to rewrite.'
      : 'No code changes were needed to match the principles.';
  }
  const reason = formatClause(plainWithTrustedCommands(rewrite.reason));
  return tone === 'mischievous'
    ? `Skipped the code rewrite (${reason}), but kept your learned principles.`
    : `Code rewrite was dropped (${reason}); principles update was kept.`;
};

export type GitHubDelivery =
  | { readonly _tag: 'PullRequest'; readonly number: number; readonly url: string }
  | { readonly _tag: 'Pushed'; readonly sha: string };

type CompletedRoundBase = {
  readonly tone: ProjectConfig['tone'];
  readonly round: Pick<Round, 'target' | 'cards'>;
  readonly url: string;
  readonly swipes: readonly { readonly verdicts: Verdicts }[];
};

export const githubCompletedRoundNote = (
  input:
    | (CompletedRoundBase & { readonly delivery?: undefined })
    | (CompletedRoundBase & {
        readonly delivery: GitHubDelivery;
        readonly targetBranch: string;
        readonly principles: PrinciplesUpdate;
        readonly skipped: readonly SkippedOperation[];
        readonly writtenRules: readonly WrittenRuleUpdate[];
        readonly rewrite: RewriteOutcome;
      }),
): string => {
  const { tone, round, url, swipes } = input;
  const plural = (count: number, singular: string) =>
    `${count} ${count === 1 ? singular : `${singular}s`}`;
  const symbol = code(round.target.symbol);
  const file = code(round.target.file);
  const command = code('@codetinder round');
  const tallies = tallyVerdicts(round, swipes);
  const swipedCards = tallies.filter(({ likes, dislikes }) => likes + dislikes > 0).length;
  const totalLikes = tallies.reduce((sum, { likes }) => sum + likes, 0);
  const totalDislikes = tallies.reduce((sum, { dislikes }) => sum + dislikes, 0);
  const swipeSummary =
    swipedCards === 0
      ? `${plural(round.cards.length, 'card')} (no swipes recorded).`
      : `${swipedCards}/${round.cards.length} ${round.cards.length === 1 ? 'card' : 'cards'} swiped (${plural(totalLikes, 'like')}, ${plural(totalDislikes, 'dislike')}).`;
  const heading =
    tone === 'mischievous'
      ? `💘 **Round learned: ${symbol}** · ${file}`
      : `**CodeTinder round learned: ${symbol}** · ${file}`;
  const footer =
    tone === 'mischievous'
      ? `[View round →](${url}) · Want another go? Comment ${command} for fresh cards.`
      : `[View round →](${url}) · Comment ${command} for a fresh round.`;

  if (input.delivery === undefined) {
    const noChanges =
      tone === 'mischievous'
        ? 'No changes needed. Your code and principles already matched.'
        : 'No changes needed; principles and code already matched.';
    return `${PR_COMMENT_MARKER}
${heading}

${swipeSummary} ${noChanges}

${footer}`;
  }

  const { delivery, targetBranch, principles, skipped, writtenRules, rewrite } = input;
  const deliveryLine =
    delivery._tag === 'PullRequest'
      ? `Opened **[#${delivery.number}](${delivery.url})**. Review and merge into ${code(targetBranch)} to accept.`
      : `Committed directly to this pull request's branch as ${code(delivery.sha.slice(0, 7))}.`;

  return [
    `${PR_COMMENT_MARKER}\n${heading}`,
    `${swipeSummary} ${deliveryLine}`,
    principlesSection(tone, principles),
    skippedOpsSection(tone, skipped),
    writtenRuleLines(writtenRules),
    rewriteSection(tone, rewrite),
    footer,
  ]
    .filter(block => block !== '')
    .join('\n\n');
};

export const githubProposalTitle = (prNumber: number): string =>
  `CodeTinder: apply learned principles to #${prNumber} 💘`;

export const githubProposalDescription = ({
  prNumber,
  roundUrl,
  summary,
  targetBranch,
}: {
  readonly prNumber: number;
  readonly roundUrl: string;
  readonly summary: string;
  readonly targetBranch: string;
}): string =>
  `💘 **Proposed by CodeTinder for #${prNumber}**

Learned from [this swiped round](${roundUrl}).

${plain(summary)}

CodeTinder leaves full CI checks to your repo. If a check fails here, fix it directly or hand this PR to your coding agent.

Merge this pull request into ${code(targetBranch)} to accept these changes, or close it to pass.
`;
