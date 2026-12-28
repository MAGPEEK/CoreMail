/**
 * Admin MCP interface (10.3, docs/mcp.md) — JSON-RPC 2.0 framing of the Model
 * Context Protocol, Streamable HTTP transport. Pure helpers, no I/O.
 *
 * Two eras on one endpoint (specification 2026-07-28, basic/versioning):
 *   legacy  2025-03-26 … 2025-11-25: `initialize` opens a session;
 *   modern  2026-07-28: no handshake and no session, every request declares its
 *           version and capabilities in `params._meta`, mirrored into headers.
 *
 * The server answers every JSON-RPC request with one `application/json`
 * response (no SSE stream; GET /mcp → 405 as the transport allows), accepts
 * notifications and client responses with 202, and does not support JSON-RPC
 * batches (removed in 2025-06-18).
 */

/** The latest legacy revision (answered to an `initialize` asking for it or for an unknown one). */
export const MCP_PROTOCOL_VERSION = '2025-11-25';

/**
 * Revisions a client may negotiate with `initialize`. They differ only in
 * features this server does not use (batching, which is refused either way;
 * tasks, icons, elicitation).
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION, '2025-06-18', '2025-03-26'];

/** The modern revision — never negotiable with `initialize`. */
export const MODERN_PROTOCOL_VERSION = '2026-07-28';

/** Every revision, as named by `server/discover` and the unsupported-version error. */
export const ALL_PROTOCOL_VERSIONS: readonly string[] = [MODERN_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS];

/** Revision assumed when a request carries no MCP-Protocol-Version header (transport spec). */
export const HEADER_DEFAULT_VERSION = '2025-03-26';

export const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** Server-defined (-32000…-32099): refused by a server policy (rate limit, origin). */
  SERVER_REFUSED: -32000,
  /** Modern: a required header is missing or differs from the body. */
  HEADER_MISMATCH: -32020,
  /** Modern. (-32021, missing client capability, is never sent: no tool needs one.) */
  UNSUPPORTED_VERSION: -32022,
} as const;

export type JsonRpcId = string | number;

export type ClassifiedMessage =
  | { kind: 'request'; id: JsonRpcId; method: string; params: Record<string, unknown> }
  | { kind: 'notification'; method: string; params: Record<string, unknown> }
  | { kind: 'response' }
  | { kind: 'invalid'; id: JsonRpcId | null; message: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is JsonRpcId =>
  (typeof v === 'string' && v.length > 0 && v.length <= 256) || (typeof v === 'number' && Number.isFinite(v));

/** Pure: what a parsed POST body is. Arrays (batches) are `invalid`. */
export function classifyMessage(body: unknown): ClassifiedMessage {
  if (Array.isArray(body)) return { kind: 'invalid', id: null, message: 'Batch requests are not supported' };
  if (!isObject(body) || body['jsonrpc'] !== '2.0') return { kind: 'invalid', id: null, message: 'Not a JSON-RPC 2.0 message' };
  const rawId = body['id'];
  const id = isId(rawId) ? rawId : null;
  if (typeof body['method'] === 'string') {
    const method = body['method'];
    const rawParams = body['params'];
    if (rawParams !== undefined && !isObject(rawParams)) {
      return { kind: 'invalid', id, message: 'params must be an object' };
    }
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (!('id' in body)) return { kind: 'notification', method, params };
    // MCP: a request id is a string or a number, never null
    if (id === null) return { kind: 'invalid', id: null, message: 'Invalid request id' };
    return { kind: 'request', id, method, params };
  }
  if ('result' in body || 'error' in body) return { kind: 'response' };
  return { kind: 'invalid', id, message: 'Not a JSON-RPC request, notification or response' };
}

/** Pure: the revision answered to `initialize` (the requested one when supported, else ours). */
export function negotiateVersion(requested: unknown): string {
  return typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested : MCP_PROTOCOL_VERSION;
}

/** Pure: is the MCP-Protocol-Version header acceptable? (Absent → the transport default.) */
export function headerVersionSupported(header: string | undefined): boolean {
  return header === undefined || header === '' || SUPPORTED_PROTOCOL_VERSIONS.includes(header.trim());
}

/** Pure: does the MCP-Protocol-Version header name a modern revision (newer than every legacy one)? */
export function isModernVersionHeader(header: string | undefined): boolean {
  return (header ?? '') > MCP_PROTOCOL_VERSION; // ISO dates order as strings
}

const META = 'io.modelcontextprotocol/';
const metaOf = (params: Record<string, unknown>): Record<string, unknown> => (isObject(params['_meta']) ? params['_meta'] : {});

/**
 * Pure: is this message served without a session (modern era)? `initialize`
 * always selects the legacy era; otherwise the version declared in `_meta`, or
 * the header, decides. A legacy version in `_meta` stays legacy.
 */
export function isModernMessage(msg: ClassifiedMessage, versionHeader: string | undefined): boolean {
  if (msg.kind === 'request' && msg.method === 'initialize') return false;
  if (isModernVersionHeader(versionHeader)) return true;
  const declared = 'params' in msg ? metaOf(msg.params)[`${META}protocolVersion`] : undefined;
  return declared !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(declared as string);
}

/** Pure: an `Mcp-Name` value, Base64 sentinel form decoded; null when malformed. */
export function decodeHeaderValue(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (/[^\t\x20-\x7e]/.test(value)) return null;
  if (!value.startsWith('=?base64?') || !value.endsWith('?=')) return value;
  const encoded = value.slice('=?base64?'.length, -'?='.length);
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.toString('base64') === encoded ? bytes.toString('utf8') : null;
}

export interface ModernRefusal { code: number; message: string; data?: unknown }

/**
 * Pure: the header and `_meta` rules of a modern message; null = acceptable.
 * Every refusal is a 400. The headers are only compared — the body decides what
 * runs. For notifications the revision defines the version header only.
 */
export function modernRefusal(
  msg: Extract<ClassifiedMessage, { kind: 'request' | 'notification' }>, header: (name: string) => string | undefined,
): ModernRefusal | null {
  const mismatch = (name: string): ModernRefusal =>
    ({ code: JSONRPC_ERRORS.HEADER_MISMATCH, message: `Header mismatch: ${name} is missing or does not match the request body` });
  const invalid = (key: string): ModernRefusal =>
    ({ code: JSONRPC_ERRORS.INVALID_PARAMS, message: `Invalid params: _meta["${META}${key}"] is missing or malformed` });
  const meta = metaOf(msg.params);
  const declared = meta[`${META}protocolVersion`];
  const version = header('mcp-protocol-version');
  if (declared !== undefined && typeof declared !== 'string') return invalid('protocolVersion');
  if (version === undefined || (declared !== undefined && declared !== version)) return mismatch('MCP-Protocol-Version');
  if (version !== MODERN_PROTOCOL_VERSION) {
    return {
      code: JSONRPC_ERRORS.UNSUPPORTED_VERSION, message: 'Unsupported protocol version',
      data: { supported: ALL_PROTOCOL_VERSIONS, requested: version.slice(0, 100) },
    };
  }
  if (msg.kind === 'notification') return null;
  if (declared === undefined) return invalid('protocolVersion');
  if (!isObject(meta[`${META}clientCapabilities`])) return invalid('clientCapabilities');
  if (header('mcp-method') !== msg.method) return mismatch('Mcp-Method');
  if (msg.method === 'tools/call') {
    const name = decodeHeaderValue(header('mcp-name'));
    if (typeof name !== 'string' || name !== msg.params['name']) return mismatch('Mcp-Name');
  }
  return null;
}

/** Pure: "name version" of a self-reported clientInfo for the audit log — no control characters, at most 100 characters. */
export function clientNameOf(info: unknown): string {
  if (!isObject(info) || typeof info['name'] !== 'string') return '';
  const name = `${info['name']}${typeof info['version'] === 'string' ? ` ${info['version']}` : ''}`;
  return name.replace(/\p{Cc}/gu, '').slice(0, 100);
}

/** Pure: the client name a modern request reports about itself. */
export function modernClientName(params: Record<string, unknown>): string {
  return clientNameOf(metaOf(params)[`${META}clientInfo`]);
}

/** Pure: may the response be `application/json`? A missing Accept header is accepted. */
export function acceptsJson(accept: string | undefined): boolean {
  if (!accept) return true;
  return accept.split(',').some((part) => {
    const type = part.split(';')[0]!.trim().toLowerCase();
    return type === 'application/json' || type === 'application/*' || type === '*/*';
  });
}

/** Pure: is the request body declared as JSON? */
export function isJsonContentType(contentType: string | undefined): boolean {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';
}

export function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

/** Pure: a modern result — its type and the server identity, which replace the handshake's. */
export function modernResult(result: Record<string, unknown>, serverInfo: unknown): Record<string, unknown> {
  return { resultType: 'complete', ...result, _meta: { [`${META}serverInfo`]: serverInfo } };
}

/** `id` undefined → left out (modern: an error that answers no request has no id). */
export function rpcError(id: JsonRpcId | null | undefined, code: number, message: string, data?: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}
