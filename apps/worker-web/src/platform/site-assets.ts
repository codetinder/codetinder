import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';

/** The swiping app's HTML, which every one of its pages is served. */
export class SiteAssets extends Context.Service<
  SiteAssets,
  { readonly appShell: Effect.Effect<string> }
>()('@codetinder/worker-web/platform/SiteAssets') {
  static readonly layer = (binding: Pick<Fetcher, 'fetch'>) =>
    Layer.succeed(
      SiteAssets,
      SiteAssets.of({
        appShell: Effect.tryPromise(async () => {
          // dist/_app/index.html: asked for by that name, the binding answers a redirect to here.
          const response = await binding.fetch('https://assets.invalid/_app/');
          if (response.status !== 200) {
            throw new Error(
              `dist/_app/index.html answered ${response.status}: build @codetinder/web and assemble it`,
            );
          }
          return response.text();
        }).pipe(Effect.orDie),
      }),
    );
}
