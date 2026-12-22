// Preload only for desk-offline-check. Old test fixtures point at several historical builds.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url).href;
const target = pathToFileURL(process.env.DESK_OFFLINE_BUILD + '/').href;
if (!target.startsWith(root) || !/^\.forex-desk\/verify-[\w-]+\/$/.test(target.slice(root.length))) {
  throw Error('Expected an isolated Desk build');
}
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.')) {
      const url = new URL(specifier, context.parentURL).href;
      const match = url.startsWith(root) && /^(?:dist|\.forex-desk\/[^/]+-build)\/(.+\.js)$/.exec(url.slice(root.length));
      if (match) return next(target + match[1], context);
    }
    return next(specifier, context);
  },
});
