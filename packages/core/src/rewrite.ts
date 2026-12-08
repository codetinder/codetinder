/**
 * What decides whether the tests pass, which a rewrite must never touch: CodeTinder's and GitLab's
 * config, CI, manifests and lockfiles, tool config, and the tests themselves. Otherwise a retry
 * could make the tests pass by changing them.
 */
const PROTECTED = [
  /^\.(codetinder|gitlab|github)\//,
  /(^|\/)\.(claude|codex|gemini|grok)\//,
  /(^|\/)\.mcp\.json$/,
  /^\.gitlab-ci\.yml$/,
  /(^|\/)(package\.json|tsconfig[^/]*\.json|Makefile|justfile|pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini|Cargo\.toml|go\.mod|go\.sum|Gemfile|[^/]*\.gemspec|build\.gradle(\.kts)?|pom\.xml)$/,
  /(^|\/)[^/]*(lock\.json|lock\.yaml|\.lock|\.lockb)$/,
  /(^|\/)[^/]*\.config\.[^/]+$/,
  /(^|\/)[^/]*\.(conf|setup)\.[^/]+$/,
  /(^|\/)(conftest|noxfile|setup)\.py$/,
  /(^|\/)\.[^/]*rc(\.[^/]+)?$/,
  /(^|\/)(__tests__|__mocks__|tests?|spec|specs)\//,
  /[._-](test|spec)s?\.[^/]+$/,
  /(^|\/)test_[^/]+$/,
];

/**
 * Whether a rewrite may change `file`: only a file in its scope (the code a pull request changes),
 * and never what decides whether the tests pass.
 */
export const isRewritable = (file: string, scope: ReadonlySet<string>): boolean =>
  scope.has(file) && !PROTECTED.some(pattern => pattern.test(file));
