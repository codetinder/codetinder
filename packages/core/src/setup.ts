export type Toolchain = {
  readonly install: string;
  readonly test: string;
};

type ToolchainCandidate = {
  readonly files: readonly string[];
  readonly toolchain: Toolchain;
};

// The commands are plain: the versions the repo pins are read when they run (see toolchain-pins),
// and each CI run provides its own isolated home, so no command carries an environment prefix or
// a cache flag.
const TOOLCHAIN_CANDIDATES: readonly ToolchainCandidate[] = [
  {
    files: ['pnpm-lock.yaml'],
    toolchain: {
      install: 'pnpm install --frozen-lockfile',
      test: 'pnpm test',
    },
  },
  {
    files: ['package-lock.json'],
    toolchain: {
      install: 'npm ci',
      test: 'npm test',
    },
  },
  {
    files: ['yarn.lock'],
    toolchain: {
      install: 'yarn install --frozen-lockfile',
      test: 'yarn test',
    },
  },
  {
    files: ['bun.lock', 'bun.lockb'],
    toolchain: {
      install: 'npx --yes bun install --frozen-lockfile',
      test: 'npx --yes bun test',
    },
  },
  {
    files: ['requirements.txt'],
    toolchain: {
      install: 'python3 -m venv /tmp/.venv && /tmp/.venv/bin/pip install -r requirements.txt',
      test: '/tmp/.venv/bin/python -m pytest',
    },
  },
  {
    files: ['go.mod'],
    toolchain: {
      install: 'go mod download',
      test: 'go test ./...',
    },
  },
];

const FALLBACK_TOOLCHAIN: Toolchain = {
  install: 'echo "Set install in .codetinder/config.json" && exit 1',
  test: 'echo "Set test in .codetinder/config.json" && exit 1',
};

/** Guesses the project's toolchain from the root's file names: the first lockfile that matches wins. */
export const guessToolchain = (fileNames: ReadonlyArray<string>): Toolchain => {
  const fileSet = new Set(fileNames);
  const candidate = TOOLCHAIN_CANDIDATES.find(({ files }) => files.some(file => fileSet.has(file)));
  return candidate === undefined ? FALLBACK_TOOLCHAIN : candidate.toolchain;
};

export type SetupFile =
  | {
      readonly path: string;
      readonly action: 'create';
      /** The whole new file. */
      readonly content: string;
    }
  | {
      readonly path: string;
      readonly action: 'update';
      /** The whole file once the setup pull request is merged. */
      readonly content: string;
      /** What the pull request adds to it, for a person to read: the section, the settings. */
      readonly added: string;
      /** The addition in a word or two: "adds a section". */
      readonly summary: string;
    };

/** A file as the default branch has it: missing, its text, or not UTF-8 text. */
export type RepoFile =
  | { readonly _tag: 'Missing' }
  | { readonly _tag: 'Text'; readonly content: string }
  | { readonly _tag: 'NotUtf8' };

/**
 * What a setup pull request does: the files it adds or updates, those it leaves (with why, and
 * what to do by hand), and what the developer should know about the result.
 */
export type SetupPlan = {
  readonly files: readonly SetupFile[];
  readonly untouched: readonly {
    readonly path: string;
    readonly reason: string;
    readonly advice: string;
  }[];
  readonly notices: readonly string[];
};
