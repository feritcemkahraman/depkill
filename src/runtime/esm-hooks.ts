// Worker-thread ESM resolve hook for Node 20.6–22.14 where Module.registerHooks is unavailable.
import { isBuiltin } from 'node:module';

let allowedUrls = new Set<string>();
let allowedBuiltins = new Set<string>();
let foldCase = false;

const fold = (value: string): string => (foldCase ? value.toLowerCase() : value);
const isDenied = (specifier: string): boolean => {
  if (!isBuiltin(specifier)) return false;
  const bare = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  return !allowedBuiltins.has(bare);
};

function denied(specifier: string): Error {
  return Object.assign(new Error(`depkill sandbox: "${specifier}" is not available to a replacement`), {
    code: 'ERR_DEPKILL_DENIED',
  });
}

export function initialize(data: { urls: string[]; allowedBuiltins: string[]; foldCase: boolean }): void {
  foldCase = data.foldCase;
  allowedUrls = new Set(data.urls);
  allowedBuiltins = new Set(data.allowedBuiltins);
}

export async function resolve(
  specifier: string,
  context: unknown,
  nextResolve: (s: string, c?: unknown) => Promise<{ url: string }>,
): Promise<{ url: string }> {
  if (isBuiltin(specifier)) {
    if (isDenied(specifier)) throw denied(specifier);
    return nextResolve(specifier, context);
  }
  let result: { url: string };
  try {
    result = await nextResolve(specifier, context);
  } catch {
    throw denied(specifier);
  }
  if (result.url.startsWith('node:')) {
    if (isDenied(result.url)) throw denied(specifier);
    return result;
  }
  if (!allowedUrls.has(fold(result.url))) throw denied(specifier);
  return result;
}
