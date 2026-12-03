import { CodeHeart } from '@codetinder/ui/react';
import { SignInLink } from './SignInLink';

/** The page's last word, a card in its gutters: the two steps of setting up, and the way in again. */
export const GetStartedCard = () => (
  <div className="mt-[clamp(5rem,10vw,8rem)] px-[clamp(1rem,3vw,3rem)]">
    <section
      className="mx-auto grid max-w-[36rem] justify-items-center rounded-[2rem] bg-card px-[clamp(1.25rem,4vw,3rem)] py-[clamp(2rem,4vw,2.75rem)] text-center shadow-lift"
      aria-labelledby="get-started-title"
    >
      <CodeHeart className="size-12 text-lipstick" />
      <h2
        id="get-started-title"
        className="mt-3 text-balance font-display text-[clamp(2rem,1.4rem_+_2vw,3rem)] font-bold leading-[1.1] text-candy-red"
      >
        Ready to meet your match?
      </h2>
      <ol className="mt-5 grid list-decimal gap-3 pl-6 text-left text-[1.1rem] leading-[1.5] text-pretty text-ink-soft marker:font-bold marker:text-lipstick [&_code]:rounded-[6px] [&_code]:bg-card-sunk [&_code]:px-[0.35em] [&_code]:text-[0.9em] [&_code]:whitespace-nowrap [&_code]:text-ink">
        <li>Sign in with GitHub, pick a repo, and merge the “Add CodeTinder 💘” setup PR.</li>
        <li>
          Run <code>npx codetinder auth</code> locally to save your agent secret to GitHub Secrets.
        </li>
      </ol>
      <SignInLink
        placement="closing"
        className="mt-6 gap-[0.6rem] px-9 py-[0.95rem] text-[1.3rem] max-sm:px-6 max-sm:text-[1.15rem]"
      />
      <p className="mt-4 text-balance text-[0.95rem] text-ink-faint">
        Free for GitHub repos during open beta. GitLab CI support is coming later.
      </p>
    </section>
  </div>
);
