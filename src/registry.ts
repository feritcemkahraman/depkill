import type { GraphNode } from './types.js';

const REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_CONCURRENCY = 8;

/**
 * Runs `fn` over `items` with at most `limit` calls in flight; results keep input order.
 * Rejects on the first failure and starts no further calls after it.
 */
export async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

function namesOf(maintainers: unknown[]): string[] {
  return maintainers.flatMap((m) => {
    const name = typeof m === 'object' && m !== null ? (m as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? [name] : [];
  });
}

/**
 * Maintainer names of one published version (its publisher when the version has no maintainers list); throws on
 * any HTTP, network, timeout or shape problem.
 * The timeout covers the whole request including the body, and its timer keeps the event loop alive meanwhile.
 */
async function versionMaintainers(node: GraphNode, timeoutMs: number): Promise<string[]> {
  const url = `${REGISTRY}/${encodeURIComponent(node.name)}/${encodeURIComponent(node.version)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`${url}: timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const doc = (await response.json()) as { maintainers?: unknown; _npmUser?: unknown } | null;
    if (Array.isArray(doc?.maintainers)) return namesOf(doc.maintainers);
    // Some versions are published without a maintainers list; the publishing account is then the one we know of.
    const publisher = namesOf(doc?.maintainers === undefined && doc?._npmUser !== undefined ? [doc._npmUser] : []);
    if (publisher.length === 0) throw new Error(`${url}: no maintainers list`);
    return publisher;
  } finally {
    clearTimeout(timer);
    controller.abort(); // releases an unread body (e.g. on HTTP errors); no-op once the body was consumed
  }
}

/**
 * Number of unique maintainer names across `nodes`, read from `GET registry.npmjs.org/<name>/<version>`.
 * Returns null when offline (fetch is never called) or when any request fails, times out or is malformed.
 */
export async function fetchMaintainers(
  nodes: GraphNode[],
  opts: { offline: boolean; timeoutMs?: number; concurrency?: number },
): Promise<number | null> {
  if (opts.offline) return null;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // m8: identical name@version nodes share the same registry document.
  const unique = [...new Map(nodes.map((node) => [`${node.name}@${node.version}`, node])).values()];
  try {
    const lists = await mapPool(unique, opts.concurrency ?? DEFAULT_CONCURRENCY, (node) => versionMaintainers(node, timeoutMs));
    return new Set(lists.flat()).size;
  } catch {
    return null;
  }
}
