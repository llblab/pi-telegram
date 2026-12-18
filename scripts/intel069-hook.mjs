/** Diagnostic process only: inject the existing text-group option, never change the production default. Zones: CI */
import { registerHooks } from 'node:module';
const target = new URL('../lib/extension.ts', import.meta.url).href;
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url !== target) return result;
  const source = Buffer.from(result.source).toString();
  const anchor = /TextGroups\.createTelegramTextGroupController<[^>]+>\(\)/g;
  if (source.match(anchor)?.length !== 1) throw new Error('Unrecognized controller');
  const delay = process.env.PROBE069 === 'short' ? 100 : 1000;
  return { ...result, source: source.replace(anchor, call => call.slice(0,-2) + `({ debounceMs: ${delay} })`) };
}});
