import type { WrittenRuleUpdate } from './agent-instructions';
import { code, fence } from './fence';
import { REST_ROUNDS } from './freshness';
import type { LearnOutcome, PrincipleChange, PrinciplesUpdate, RewriteOutcome } from './learn';
import type { SkippedOperation } from './learn-operations';
import { defuse, plain } from './notes';
import { PRINCIPLES_PATH, type Rule, rulesOf } from './principles';
import type { ProjectConfig } from './project-config';
import type { Round } from './round';
import type { EnvironmentFailure } from './sandbox-diagnosis';
import { tallyVerdicts, type Verdicts } from './swipes';

export const roundCommentMarker = (roundId: string): string =>
  `<!-- codetinder:round:${roundId} -->`;

export const learnCommentMarker = (askId: string): string => `<!-- codetinder:learn:${askId} -->`;

export const skipCommentMarker = (headSha: string): string => `<!-- codetinder:skip:${headSha} -->`;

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

export const roundNoteTone = (commentBody: string): ProjectConfig['tone'] =>
  commentBody.split('\n')[1]?.startsWith('💘') === true ? 'mischievous' : 'plain';

export const githubRoundNote = ({
  tone,
  round,
  roundId,
  url,
  isFresh,
  eligibleCards,
}: {
  readonly tone: ProjectConfig['tone'];
  readonly round: Pick<Round, 'target' | 'reason' | 'cards'>;
  readonly roundId: string;
  readonly url: string;
  readonly isFresh: boolean;
  readonly eligibleCards?: number;
}): string => {
  const symbol = code(round.target.symbol);
  const file = code(round.target.file);
  const count = round.cards.length;
  const reason = formatSentence(plain(round.reason));
  const qr = `<img src="${url}/qr.svg" alt="QR code: scan to swipe on your phone" width="140" height="140" />`;
  const command = code('@codetinder round');
  const freshness =
    eligibleCards === undefined
      ? ''
      : `${eligibleCards} of these ${count} cards explore questions outside this repository's last ${REST_ROUNDS} judged rounds.`;
  const marker = roundCommentMarker(roundId);

  if (tone === 'mischievous') {
    const mischievousFreshness = freshness === '' ? '' : ` Fresh faces: ${freshness}`;
    return `${marker}
💘 **${isFresh ? 'Fresh round: ' : ''}${symbol} caught my eye** · ${file}

${reason} So I tried ${count} little changes on it, one per card; each one's meant to behave just like yours, and your tests agree.${mischievousFreshness} Like the ones you prefer, and show me your type:

**[Swipe on the round →](${url})**

Prefer to swipe on your phone? Scan me 📱💘

${qr}

When you're done, press **Done** and I'll learn from your swipes, then propose this PR rewritten your way. Not your type? Comment ${command} and I'll deal fresh cards.`;
  }

  const plainFreshness = freshness === '' ? '' : ` ${freshness}`;
  return `${marker}
**CodeTinder ${isFresh ? 'fresh round' : 'round'}: ${symbol}** · ${file}

${reason} CodeTinder made ${count} cards, each one small change to this function, meant to behave like the original, and the project's tests pass on it.${plainFreshness} Like a card if you prefer the change, dislike it if you prefer the original.

**[Swipe on the round →](${url})**

Or scan to open it on your phone:

${qr}

After swiping, press **Done**: CodeTinder learns from the swipes and proposes a rewrite of this pull request in that style. For a fresh round on the latest commit, comment ${command}.`;
};

export const githubCompletedRoundNote = ({
  tone,
  round,
  roundId,
  url,
  swipes,
  delivery,
}: {
  readonly tone: ProjectConfig['tone'];
  readonly round: Pick<Round, 'target' | 'cards'>;
  readonly roundId: string;
  readonly url: string;
  readonly swipes: readonly { readonly verdicts: Verdicts }[];
  readonly delivery?: GitHubDelivery;
}): string => {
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
  const statusLine = (() => {
    if (delivery === undefined) {
      return tone === 'mischievous'
        ? 'No changes needed — your code and principles already matched.'
        : 'No changes needed; principles and code already matched.';
    }
    if (delivery._tag === 'PullRequest') {
      return `Proposed changes in **[#${delivery.number}](${delivery.url})**.`;
    }
    return `Pushed changes as ${code(delivery.sha.slice(0, 7))}.`;
  })();
  const heading =
    tone === 'mischievous'
      ? `💘 **Round learned: ${symbol}** · ${file}`
      : `**CodeTinder round learned: ${symbol}** · ${file}`;
  const footer =
    tone === 'mischievous'
      ? `[View round →](${url}) · Want another go? Comment ${command} for fresh cards.`
      : `[View round →](${url}) · Comment ${command} for a fresh round.`;

  return `${roundCommentMarker(roundId)}
${heading}

${swipeSummary} ${statusLine}

${footer}`;
};

const URL_CREDENTIALS = /(\/\/)[^\s/@]+:[^\s/@]*@/g;

const outputDetails = (outputTail: string): string =>
  outputTail.trim() === ''
    ? ''
    : `\n\n<details><summary>Output</summary>\n\n${fence(defuse(outputTail.replaceAll(URL_CREDENTIALS, '$1***@')))}\n\n</details>`;

export const githubSkippedNote = ({
  tone,
  headSha,
  markerKey = headSha,
  reason,
  environment,
}: {
  readonly tone: ProjectConfig['tone'];
  readonly headSha: string;
  readonly markerKey?: string;
  readonly reason: string;
  readonly environment?: EnvironmentFailure;
}): string => {
  const marker = skipCommentMarker(markerKey);
  const formattedReason = formatSentence(plain(reason));
  const commandLine =
    environment?.command !== undefined && environment.exitCode !== undefined
      ? `\n\nIt ran ${code(environment.command)} and exited with code ${environment.exitCode}.`
      : '';
  const tail = environment !== undefined ? outputDetails(environment.outputTail) : '';

  if (tone === 'mischievous') {
    return `${marker}
💔 **No round this time**

${formattedReason}${commandLine}${tail}

Nothing on this pull request changed. Comment ${code('@codetinder round')} once it's ready, or I'll try again on your next PR.`;
  }

  return `${marker}
**CodeTinder skipped this pull request**

${formattedReason}${commandLine}${tail}

Nothing on this pull request was changed.`;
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
    if (tone === 'mischievous') {
      const clause = formatClause(plain(rewrite.summary));
      const detail = clause === '' ? '' : ` (${clause})`;
      return `Rewrote ${fileList} to match${detail}. Verified with ${code(rewrite.testCommand)}.`;
    }
    return `Rewrote ${fileList}: ${formatSentence(plain(rewrite.summary))} Passed ${code(rewrite.testCommand)}.`;
  }
  if (rewrite._tag === 'Unchanged') {
    return tone === 'mischievous'
      ? 'Your changed code already fits your principles. Nothing to rewrite.'
      : 'No code changes were needed to match the principles.';
  }
  const reason = formatClause(plain(rewrite.reason));
  return tone === 'mischievous'
    ? `Skipped the code rewrite (${reason}), but kept your learned principles.`
    : `Code rewrite was dropped (${reason}); principles update was kept.`;
};

export type GitHubDelivery =
  | { readonly _tag: 'PullRequest'; readonly number: number; readonly url: string }
  | { readonly _tag: 'Pushed'; readonly sha: string };

export const githubLearnNote = ({
  tone,
  askId,
  principles,
  skipped,
  writtenRules,
  rewrite,
  delivery,
  targetBranch,
}: {
  readonly tone: ProjectConfig['tone'];
  readonly askId: string;
  readonly principles: PrinciplesUpdate;
  readonly skipped: readonly SkippedOperation[];
  readonly writtenRules: readonly WrittenRuleUpdate[];
  readonly rewrite: RewriteOutcome;
  readonly delivery: GitHubDelivery;
  readonly targetBranch: string;
}): string => {
  const marker = learnCommentMarker(askId);
  const heading = (() => {
    if (tone === 'mischievous') {
      return delivery._tag === 'PullRequest'
        ? `💘 **Learned your type: opened #${delivery.number}**`
        : `💘 **Learned your type: pushed ${code(delivery.sha.slice(0, 7))}**`;
    }
    return delivery._tag === 'PullRequest'
      ? `**CodeTinder learned from your swipes: opened #${delivery.number}**`
      : `**CodeTinder learned from your swipes: pushed ${code(delivery.sha.slice(0, 7))}**`;
  })();
  const deliveryLine =
    delivery._tag === 'PullRequest'
      ? `Review and merge **[#${delivery.number}](${delivery.url})** into ${code(targetBranch)} to accept.`
      : `Committed directly to this pull request's branch as ${code(delivery.sha.slice(0, 7))}.`;

  return [
    marker,
    heading,
    principlesSection(tone, principles),
    skippedOpsSection(tone, skipped),
    writtenRuleLines(writtenRules),
    rewriteSection(tone, rewrite),
    deliveryLine,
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

Merge this pull request into ${code(targetBranch)} to accept the updated \`${PRINCIPLES_PATH}\` and rewrite, or close it to pass.
`;

export type GitHubLearnNoteInput = Omit<LearnOutcome, '_tag'>;
