import { CodeHeart } from '@codetinder/ui/react';
import { SignInLink } from './SignInLink';

/** Closing GitHub beta panel: explains the zero-knowledge agent credential model before sign-in. */
export const BetaClosing = () => (
  <div className="mt-[clamp(5rem,10vw,8rem)] px-[clamp(1rem,3vw,3rem)]">
    <section
      className="mx-auto grid max-w-[40rem] justify-items-center rounded-[2rem] bg-card px-[clamp(1.25rem,4vw,3rem)] py-[clamp(2rem,4vw,2.75rem)] text-center shadow-lift"
      aria-labelledby="beta-closing-title"
    >
      <CodeHeart className="size-12 text-lipstick" />
      <h2
        id="beta-closing-title"
        className="mt-3 text-balance font-display text-[clamp(2rem,1.4rem_+_2vw,3rem)] font-bold leading-[1.1] text-candy-red"
      >
        Free in beta on GitHub
      </h2>
      <p className="mt-3 max-w-[46ch] text-pretty text-[1.05rem] leading-[1.55] text-ink-soft">
        Runs your own agent inside your GitHub Actions. Credentials are encrypted locally with
        X25519 to your repo's public key, and the private key lives only in GitHub Secrets.
      </p>
      <SignInLink
        placement="closing"
        className="mt-6 gap-[0.6rem] px-9 py-[0.95rem] text-[1.25rem] max-sm:px-7 max-sm:text-[1.1rem]"
      />
    </section>
  </div>
);
