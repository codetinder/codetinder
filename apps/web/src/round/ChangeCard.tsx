import type { BrowserRoundDetail } from '@codetinder/api/github';
import type { Card } from '@codetinder/core';
import { CodeDiff } from '@codetinder/ui/react';
import { blobUrl } from '../github-urls';
import { CardInfo } from './CardInfo';
import { SymbolPeek } from './SymbolPeek';

/**
 * A card's face: its one change, as a diff of the whole function, never naming its principle. On
 * top of the deck, the names it knows open their definitions and an info button says what changed.
 */
export const ChangeCard = ({
  details: { round, repoHtmlUrl, headSha },
  card,
  isTop,
}: {
  readonly details: BrowserRoundDetail;
  readonly card: Card;
  readonly isTop: boolean;
}) => {
  const definitions = new Map(round.context.map(snippet => [snippet.symbol, snippet]));
  const renderSymbol = (symbol: string) => {
    const snippet = definitions.get(symbol);
    if (snippet === undefined) return symbol;
    return (
      <SymbolPeek
        snippet={snippet}
        fileUrl={blobUrl({ repoHtmlUrl, sha: headSha, file: snippet.file })}
      />
    );
  };
  return (
    <>
      <CodeDiff
        before={round.target.text}
        after={card.after}
        symbols={[...definitions.keys()]}
        layout="wrap-on-touch"
        renderSymbol={isTop ? renderSymbol : undefined}
      />
      {isTop && <CardInfo operation={card.operation} change={card.change} />}
    </>
  );
};
