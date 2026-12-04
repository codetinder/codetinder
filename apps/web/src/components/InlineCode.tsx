/** A sentence as written, its backticked spans in monospace as markdown shows them. */
export const InlineCode = ({ markdown }: { readonly markdown: string }) =>
  // Split at a captured span, the odd pieces are the code.
  markdown.split(/`([^`]+)`/).map((piece, index) =>
    index % 2 === 1 ? (
      <code
        key={index}
        className="box-decoration-clone rounded-[6px] bg-card-sunk px-[0.3em] font-mono text-[0.88em] text-ink"
      >
        {piece}
      </code>
    ) : (
      piece
    ),
  );
