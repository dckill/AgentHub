import { z } from 'zod';

// Opt in inside the method payload. Older readers strip unknown object fields,
// whereas the outer authenticated envelope deliberately rejects extra fields.
export const fileRpcEncoding = z.literal('deflate-raw');
export const MAX_FILE_RPC_JSON_BYTES = 8 * 1024 * 1024;
export const MIN_FILE_RPC_JSON_BYTES = 4096;
export const compressedFileRpcSchema = z.object({
  __fileRpcEncoding: fileRpcEncoding,
  bytes: z.number().int().min(MIN_FILE_RPC_JSON_BYTES).max(MAX_FILE_RPC_JSON_BYTES),
  data: z.string().min(1).max(MAX_FILE_RPC_JSON_BYTES),
}).strict();

export function supportsFileRpcCompression(method: string, request: unknown): boolean {
  if (!request || typeof request !== 'object') return false;
  const r = request as Record<string, unknown>;
  switch (method) {
    case 'readFile': return r.offset === undefined && r.length === undefined;
    case 'getDirectoryTree':
    case 'listDirectory': return true;
    case 'ripgrep': return Array.isArray(r.args) && r.args[0] === '--files';
    case 'exec': return r.executable === 'git' && Array.isArray(r.args) &&
      ['status', 'diff', 'log', 'ls-files'].includes(r.args[0]);
    default: return false;
  }
}

export const fileListingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('first'), limit: z.number().int().positive().max(500) }),
  z.object({ kind: z.literal('children'), prefix: z.string().max(16_384) }),
]);
export type FileListing = z.infer<typeof fileListingSchema>;

// Keep rg ignore rules and only send the paths shown in this view. Also used
// on the client when an older runner returns an unfiltered list.
export function projectFileListing(stdout: string, listing: FileListing): string[] {
  const paths = new Set<string>();
  let start = 0;
  while (start < stdout.length) {
    const end = stdout.indexOf('\n', start);
    const path = stdout.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
    start = end < 0 ? stdout.length : end + 1;
    if (!path) continue;
    if (listing.kind === 'first') {
      paths.add(path);
      if (paths.size >= listing.limit) break;
    } else if (path.startsWith(listing.prefix) && path !== listing.prefix) {
      const slash = path.indexOf('/', listing.prefix.length);
      paths.add(slash < 0 ? path : path.slice(0, slash + 1));
    }
  }
  return [...paths];
}
