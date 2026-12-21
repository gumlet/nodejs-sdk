// File generated from our OpenAPI spec by Scalar. See README.md for details.

import type { Gumlet } from '../client';
import type { Fetch } from '../internal/builtin-types';
import type { RequestOptions } from '../internal/request-options';
import { toFile } from '../internal/to-file';
import { getName, isAsyncIterable, makeFile, type Uploadable } from '../internal/uploads';
import { castToError, isAbortError } from '../internal/errors';
import { buildHeaders } from '../internal/headers';
import { CancelReadableStream, getDefaultFetch } from '../internal/shims';
import { isRunningInBrowser } from '../internal/detect-platform';
import { TRANSPORT_FIELDS, pickFetchOptions } from '../internal/transport-options';
import { sleep } from '../internal/utils/sleep';
import { encodeUTF8 } from '../internal/utils/bytes';
import { MAX_ERROR_BODY_BYTES, readBodyText } from '../internal/utils/body';
import { redactErrorMessage } from '../internal/utils/log';
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  GumletError,
} from './error';

/** How a generated signed-upload method sends its file; fixed when the SDK is generated. */
export type SignedUploadSpec = {
  /** Wire-name path to the upload URL in the initiating response. */
  readonly urlField: readonly string[];
  readonly method: 'PUT' | 'POST';
  /** `binary` sends the raw bytes; `multipart` sends `multipart/form-data` with the file as one part. */
  readonly body: 'binary' | 'multipart';
  /** Form field the file is sent under, for a `multipart` upload. */
  readonly multipartField?: string;
  /** Configured `Content-Type` of a `binary` upload. */
  readonly contentType?: string;
  /** Wire-name path to a string map of headers the upload must carry, in the initiating response. */
  readonly headersField?: readonly string[];
};

/** `Content-Type` of a `binary` upload when neither the SDK nor the file names one. */
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/** Largest single retry delay, matching the client's own backoff ceiling. */
const MAX_RETRY_DELAY_MS = 8_000;

/**
 * Errors raised for the upload host itself — its error status, or a failure to reach it — rather
 * than for the API. Held aside rather than marked on the error, so the SDK's error classes and what
 * they serialize to stay the same; a `WeakSet` lets each error be collected as usual.
 */
const uploadHostErrors = new WeakSet<object>();

/** Records `error` as raised for the upload host and returns it, for `throw`. */
const fromUploadHost = <E extends object>(error: E): E => {
  uploadHostErrors.add(error);
  return error;
};

/**
 * Whether `error` was raised for the host a pre-signed URL names rather than for the API: the upload
 * host answered with an error status (a `PermissionDeniedError` for an expired URL, say), or could not
 * be reached.
 *
 * The status errors are the same classes the API's own failures raise, so a 401 or 403 reads like a
 * rejected credential. The client never sends its credentials to the upload host, so a caller that
 * would re-authenticate on one should check this first: the remedy is a fresh pre-signed URL, which
 * calling the method again requests.
 *
 * A redirect from the upload host is not counted: the SDK refuses to follow it rather than the host
 * failing the upload, and its error carries no status. Neither are a refused URL or header, which the
 * SDK raises before anything reaches the host.
 */
export const isSignedUploadHostError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && uploadHostErrors.has(error);

/**
 * Where the functions declared with {@link signedUploadTransport} are kept: a `WeakSet` on `globalThis`
 * under a registry symbol, so the ESM and CommonJS builds, and another SDK, share one record.
 *
 * Kept by identity rather than as a property on the function: a `Proxy` without a `get` trap, or a
 * function whose prototype is the declared one, would read an own or inherited property as declared
 * and carry a credential its `apply` trap adds. A `WeakSet` answers only for the declared function
 * itself. A runtime that refuses the global keeps the record to this copy of the SDK.
 */
const DECLARED_TRANSPORTS = Symbol.for('scalar-sdk.signed-upload-transport');

/** The shared record of declared transports; see {@link DECLARED_TRANSPORTS}. */
const declaredTransports: WeakSet<object> = (() => {
  const registry = globalThis as unknown as Record<symbol, unknown>;
  const existing = registry[DECLARED_TRANSPORTS];
  if (existing instanceof WeakSet) return existing as WeakSet<object>;
  const created = new WeakSet<object>();
  try {
    Object.defineProperty(globalThis, DECLARED_TRANSPORTS, { value: created });
  } catch {
    // A frozen or locked-down global: the declaration still holds for this copy of the SDK.
  }
  return created;
})();

/**
 * Declares that `fetch` sends a request as handed over: no credentials, cookies or headers of its own,
 * and no redirects it follows itself. Pass the result as the client's `fetch` option (or assign it to
 * `client.fetch`) and a file upload to the pre-signed URL an API response names goes through it, for a
 * caller whose proxy or TLS setup lives only in their `fetch`.
 *
 * Off unless declared: a `fetch` that adds a credential to every request, such as a token-refresh
 * wrapper, would put it on a request to a host the API's response named, so an undeclared `fetch`
 * never sees an upload, which goes through the platform's `fetch` with the transport fields of
 * `fetchOptions` instead. The SDK still builds the upload's request itself (the file, its
 * `Content-Type` and the headers the response named; never the client's credentials, default headers
 * or telemetry) and keeps its own URL checks, retries, timeout and redirect refusal. The declaration
 * is the caller's word about that very function, checked against whatever `client.fetch` holds when
 * the upload is sent, so a wrapper around a declared `fetch` (a closure, a bound copy, a `Proxy`) is
 * undeclared until it says so itself. A declared `fetch` that still adds a credential must add it only
 * for the API's own origin.
 *
 * The upload calls it as `fetch(url, init)` with a string URL, whatever the client's compatibility
 * profile hands its own requests, so it must read the method, body, headers and signal from `init`.
 * The upload's timeout and abort end the attempt even if it ignores `init.signal`.
 *
 * Returns `fetch` itself, so the call reads `new Client({ fetch: signedUploadTransport(myFetch) })`.
 */
export const signedUploadTransport = <F extends (...args: never[]) => unknown>(fetch: F): F => {
  declaredTransports.add(fetch);
  return fetch;
};

/**
 * The `fetch` an upload goes through: `clientFetch` when the caller declared it with
 * {@link signedUploadTransport}, else the platform's (which throws when there is none). A
 * compatibility profile's adapter over an `HTTPClient` object is built by the SDK, so it is undeclared
 * unless the caller declares it, which vouches for that object's hooks too.
 */
const uploadTransport = (clientFetch: Fetch): Fetch =>
  declaredTransports.has(clientFetch) ? clientFetch : getDefaultFetch();

/** The `fetch` this client's uploads go through; see {@link uploadTransport}. */
const resolvedUploadFetch = (client: Gumlet): Fetch => uploadTransport(client.fetch);

/**
 * Whether this client's uploads go out through the runtime's own `fetch`, which (where
 * `streamsRequestBodies` holds) sends a stream body with the length it is given, rather than a caller's: a declared transport, or the
 * client's own `fetch` option when uploads go through the client. A caller's `fetch` may not take a
 * stream body (node-fetch turns one into `"[object ReadableStream]"`), so it is only ever handed a
 * `Blob`. A runtime with no global `fetch` answers `false`; the upload reports that itself.
 */
const sendsThroughPlatformFetch = (client: Gumlet): boolean => {
  try {
    return isPlatformFetch(resolvedUploadFetch(client));
  } catch {
    return false;
  }
};

/** Whether `fetch` is the runtime's own; `false` where there is none to compare with. */
const isPlatformFetch = (fetch: Fetch): boolean => {
  try {
    return fetch === getDefaultFetch();
  } catch {
    return false;
  }
};

/**
 * Reads a value out of a response body by wire-name path, or `undefined` when any step is missing.
 * A body the client handed back as text is parsed as JSON first (see `decodedBody`).
 *
 * Deliberately walks own properties only, so a path segment such as `__proto__` or `constructor` in
 * the generated spec reads nothing rather than something off the prototype chain.
 */
export const readSignedUploadField = (value: unknown, path: readonly string[]): unknown => {
  let current: unknown = decodedBody(value);
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

/**
 * The initiating response as a value to read fields from: a body the client handed back as text is
 * parsed as JSON first.
 *
 * The client decodes JSON only for a JSON media type, so an API that labels the body it issues upload
 * URLs in with `text/plain`, `application/x-amz-json-1.1` or nothing at all would otherwise leave
 * every field unreadable. Text that is not JSON is returned as is and reads as a missing field.
 */
const decodedBody = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/**
 * Reads a path parameter for the confirm step off the initiating response.
 *
 * Throws rather than filling the path with `undefined`: a confirm request sent to `/files/undefined`
 * would at best 404 and at worst act on a resource nobody named. A `.` or `..` segment is refused too:
 * the URL parser resolves it away, sending the confirm to another endpoint. The path tag refuses one
 * only once the confirm is built, after the file is sent, so the call reads this before the upload.
 */
export const signedUploadPathParam = (value: unknown, path: readonly string[]): string => {
  const found = readSignedUploadField(value, path);
  if (typeof found === 'string' && found.length > 0) {
    const segment = found.split('/').find((part) => part === '.' || part === '..');
    if (segment !== undefined) {
      throw new GumletError(
        `The upload response's \`${path.join('.')}\` contains a "${segment}" segment, so the upload cannot be confirmed.`,
      );
    }
    return found;
  }
  if (typeof found === 'number' && Number.isFinite(found)) return String(found);
  throw new GumletError(
    `Expected the upload response to carry a non-empty \`${path.join('.')}\` to confirm the upload with.`,
  );
};

/** What the confirm step's own endpoint asks of a request, fixed when the SDK is generated. */
export type SignedUploadConfirmDefaults = {
  /** The `Accept` the confirm endpoint's plain method would send, when it overrides the client default. */
  readonly accept?: string;
  /** The `Content-Type` of the step's body, when it is not the client's `application/json`. */
  readonly contentType?: string;
  /** Whether the confirm response is handed back as raw bytes rather than decoded. */
  readonly binaryResponse?: boolean;
};

/**
 * The request options the confirm request is sent with: the call's options minus what was meant for
 * the initiating request alone — its body, query, path, method and idempotency key — plus the
 * negotiation the confirm endpoint's own method would use.
 *
 * Everything else rides along, whatever the options type holds: the abort signal, deadlines, retry
 * settings, the caller's headers and fetch options, and any base-URL override. A caller's base-URL
 * override routes the confirm just as it routes the initiating request (the confirm operation's own
 * server, when it declares one, is only the default the generated call passes ahead of these), and a
 * confirm sent without the call's deadline could hang. Replaying the idempotency key would have an
 * idempotency-aware API answer the confirm with the initiating response, or reject the key as reused.
 */
export const signedUploadConfirmOptions = (
  options: RequestOptions | undefined,
  defaults: SignedUploadConfirmDefaults = {},
): RequestOptions => {
  const confirm: Record<string, unknown> = { ...options };
  for (const key of ['body', 'query', 'path', 'method', 'idempotencyKey', '__binaryResponse'])
    delete confirm[key];
  if (defaults.accept || defaults.contentType) {
    const stated = {
      ...(defaults.accept ? { Accept: defaults.accept } : {}),
      ...(defaults.contentType ? { 'Content-Type': defaults.contentType } : {}),
    };
    confirm['headers'] = buildHeaders([stated, options?.headers]);
  }
  if (defaults.binaryResponse) confirm['__binaryResponse'] = true;
  return confirm as RequestOptions;
};

/**
 * `options` with `contentType` stated ahead of the caller's own headers, for an initiating request whose
 * body (a multi-file upload's keys) is a JSON type other than the client's `application/json`.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export const signedUploadContentType = (options: RequestOptions, contentType: string): RequestOptions => ({
  ...options,
  headers: buildHeaders([{ 'Content-Type': contentType }, options.headers]),
});

/**
 * The file a signed upload sends, opened before the initiating request but not read into memory.
 *
 * `blob` is read from where it lives (memory, or the disk for a `File` from a file input, a `BunFile`
 * or a Node `fs.openAsBlob` file) as the request goes out, and read again from its start on a retry;
 * see {@link sendsBlobAsStream} for how Node sends it. `stream` is a body of known length that can be
 * read only once, so it is sent without retries; see {@link readSignedUploadFile} for which inputs
 * become one.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export type SignedUploadContent =
  | {
      readonly kind: 'blob';
      readonly blob: Blob;
      readonly name: string;
      /** For a `Blob` reopened by path from a read stream, the file it must still name; see `stillNames`. */
      readonly file?: OpenedFile;
      /**
       * Set for a stream of unknown size that ended before it filled the first part of a multipart
       * upload: it takes the single upload whatever its size, since a complete call lists at least one part.
       */
      readonly endedEarly?: true;
    }
  | {
      readonly kind: 'stream';
      readonly stream: ReadableStream<Uint8Array>;
      readonly length: number;
      readonly name: string;
    }
  | {
      /**
       * A file of unknown size for a multipart upload, read one part at a time. Its first part is read
       * already (a whole one, or it would have ended early) and put back to be read again.
       */
      readonly kind: 'chunks';
      readonly source: ByteSource;
      readonly name: string;
    };

/**
 * Opens the file a signed upload sends, before the initiating request is made, without reading it
 * into memory where its source allows that.
 *
 * - A `Blob` (a `File`, a `BunFile`, a `toFile()` result) is kept as is; a `BunFile` only when it
 *   names a regular file with a stated length, and anything else (`Bun.stdin`, a FIFO) is read now.
 * - A Node `fs.createReadStream(path)` of a regular file, not read from yet, is reopened as a
 *   disk-backed `Blob` through `fs.openAsBlob` (Node 20.16+ and 22.3+, which hand out `node:fs`
 *   through `process.getBuiltinModule`), honouring its `start` and `end`; see
 *   {@link openReadStreamAsBlob}.
 * - A `Response` whose body is uncompressed and whose `Content-Length` says how long it is, for a
 *   `binary` upload through the platform `fetch` on Node or Bun, is streamed through once. That is
 *   also how to upload any other stream: wrap it as
 *   `new Response(stream, { headers: { 'Content-Length': String(size) } })`.
 *
 * Anything else, and each of these where the runtime lacks what it needs, is read into memory with
 * `toFile`. Opening or reading it first means a file that cannot be opened (a missing path,
 * a value that is not a file at all) fails the call before the API has created an upload that would
 * never receive it. A file that becomes unreadable after that fails the upload itself, as the SDK's own
 * error, without a retry (see {@link uploadToSignedURL}).
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export async function readSignedUploadFile(
  file: Uploadable,
  client?: Gumlet,
  body: SignedUploadSpec['body'] = 'multipart',
  parts?: SignedUploadPartsSpec,
): Promise<SignedUploadContent> {
  const content = await openSignedUploadFile(file, client, body, parts);
  if (!parts) return content;
  const size = contentSize(content);
  const limit = parts.bounds.maxParts * parts.bounds.maxPartSize;
  if (size !== undefined && size > limit) {
    releaseSignedUploadFile(content);
    throw new GumletError(
      `The file to upload is ${size} bytes, more than the ${limit} bytes a multipart upload can carry.`,
    );
  }
  return content;
}

/** The SDK's error for a file that needs more than `plan.bounds.maxParts` parts of `plan.partSize`. */
const tooManyParts = (plan: SignedUploadPartsSpec): Error =>
  new GumletError(
    `The file to upload needs more than ${plan.bounds.maxParts} parts of ${plan.partSize} bytes; pass a larger \`${plan.overrides.partSize}\`.`,
  );

/** The size of an opened file, or `undefined` for a stream of unknown size. */
const contentSize = (content: SignedUploadContent): number | undefined =>
  content.kind === 'blob' ? content.blob.size : content.kind === 'stream' ? content.length : undefined;

/** A failure reading the file mid-upload, as the SDK's own error: the file, not the upload host, failed. */
const unreadableFile = (error: unknown): Error =>
  new GumletError(`The file to upload could not be read: ${castToError(error).message}`);

/**
 * Opens `file` as {@link readSignedUploadFile} describes. Given `parts`, a file whose size cannot be
 * known — a stream it would otherwise read whole: a `Response` that cannot go out as itself, an
 * `fs.ReadStream` it cannot reopen by path, `Bun.stdin` or a FIFO — is read only as far as its first
 * part ({@link SignedUploadPartsSpec.partSize}) instead. A stream that ends before that becomes a
 * `Blob` for the single upload; one that fills it goes in parts, read one part at a time.
 */
async function openSignedUploadFile(
  file: Uploadable,
  client: Gumlet | undefined,
  body: SignedUploadSpec['body'],
  parts?: SignedUploadPartsSpec,
): Promise<SignedUploadContent> {
  if (typeof Blob !== 'undefined' && file instanceof Blob) {
    // A `BunFile` is a path read only when it is sent, and read again on a retry. Kept as it is only
    // when that path is a regular file with a stated length; anything else (`Bun.stdin`, a FIFO, a
    // missing path) is read into memory now, once: a pipe read twice sends nothing the second time, and
    // a missing file must fail the call before the API creates an upload.
    if (await isUnstableBunFile(file)) {
      const name = getName(file) ?? '';
      if (parts) return firstPart(byteSource(file.stream()), name, parts, file.type);
      // Read the bytes themselves: `toFile` keeps a `Blob` it is handed by reference, which would leave
      // the pipe to be read, and drained, by the first attempt.
      const read = makeFile(
        [await file.arrayBuffer()],
        name || undefined,
        file.type ? { type: file.type } : undefined,
      );
      return { kind: 'blob', blob: read, name };
    }
    return { kind: 'blob', blob: file, name: getName(file) ?? '' };
  }
  const fromPath = await openReadStreamAsBlob(file);
  if (fromPath) return fromPath;
  // A one-shot stream only where it goes out as one: a binary upload through the platform `fetch`. A
  // multipart part or a caller's `fetch` (see `sendsThroughPlatformFetch`) needs a `Blob`, so the body
  // is read here, before the initiating request, where a download that breaks off still fails the call
  // before any upload exists.
  const sentAsStream = body === 'binary' && client !== undefined && sendsThroughPlatformFetch(client);
  const streamed = sentAsStream ? streamedResponse(file) : undefined;
  if (streamed) return streamed;
  const unsized = parts ? unsizedSource(file) : undefined;
  if (unsized && parts) return firstPart(unsized.source, unsized.name, parts);
  const read = await toFile(file);
  return { kind: 'blob', blob: read, name: read.name };
}

/**
 * A stream of unknown size to read a multipart upload's parts from, or `undefined` for an input
 * `toFile` reads (or refuses) better: a `Response` whose body is readable, or any other async iterable
 * (an `fs.ReadStream` the SDK cannot reopen by path, a Node `Readable`).
 */
const unsizedSource = (file: unknown): { readonly source: ByteSource; readonly name: string } | undefined => {
  if (typeof Response !== 'undefined' && file instanceof Response) {
    // A used or locked body has a reader the SDK cannot take over; `toFile` reports that.
    if (file.body === null || file.bodyUsed || file.body.locked) return undefined;
    return { source: byteSource(file.body), name: responseName(file) };
  }
  if (isAsyncIterable(file)) return { source: byteSource(file), name: getName(file) ?? '' };
  return undefined;
};

/**
 * Reads the first part of a stream of unknown size: a whole part leaves the rest to read in parts, and
 * a stream that ends short of one is sent whole as the single upload (see `endedEarly`), as a `Blob` of
 * `type` when the source has one.
 */
const firstPart = async (
  source: ByteSource,
  name: string,
  parts: SignedUploadPartsSpec,
  type?: string,
): Promise<SignedUploadContent> => {
  let head: Uint8Array;
  try {
    head = await source.read(parts.partSize);
  } catch (error) {
    source.release();
    throw error;
  }
  if (head.length === parts.partSize) {
    source.unread(head);
    return { kind: 'chunks', source, name };
  }
  source.release();
  // The source's own type (a `BunFile`'s), as the single upload's read of it keeps.
  const blob = makeFile([head], name || undefined, type ? { type } : undefined);
  return { kind: 'blob', blob, name, endedEarly: true };
};

/**
 * Lets go of a file {@link readSignedUploadFile} opened when the call fails before any upload attempt
 * takes it: the initiating request fails, or its response names no usable URL. Only a one-shot body
 * holds anything then, a streamed `Response` whose connection would otherwise stay open, stalled, until
 * the `Response` is collected. A body an attempt already took is locked, and that attempt releases it.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export function releaseSignedUploadFile(content: SignedUploadContent): void {
  if (content.kind === 'chunks') return content.source.release();
  if (content.kind !== 'stream' || content.stream.locked) return;
  // Nothing waits on the cancellation; a body that fails to cancel has nothing left to release.
  content.stream.cancel().catch(() => {});
}

/**
 * Whether `file` is a `BunFile` that cannot be read again the same way: one whose path names no
 * regular file with a stated length (`Bun.stdin`, a FIFO, an empty file), or nothing at all.
 *
 * Bun gives every `Blob` the `BunFile` methods, so a method's presence says nothing; what `stat()`
 * answers does. It resolves to nothing for a `Blob` held in memory (a `new Blob`, a `File`, a
 * `toFile()` result), which is kept as it is, to the stats of the path a `BunFile` names, and rejects
 * for a path that names nothing. A Bun too old for `stat()` falls back to asking `node:fs` about the
 * name, which an in-memory `File` named like a file in the working directory could pass.
 */
const isUnstableBunFile = async (file: Blob): Promise<boolean> => {
  const bunFile = file as { exists?: unknown; stat?: unknown };
  if (typeof bunFile.stat === 'function') {
    let stats: { isFile?: () => boolean; size?: unknown } | undefined;
    try {
      stats = await (bunFile.stat as () => Promise<typeof stats>).call(file);
    } catch {
      return true;
    }
    if (stats === undefined || stats === null) return false;
    return !(typeof stats.isFile === 'function' && stats.isFile() && Number(stats.size) > 0);
  }
  return typeof bunFile.exists === 'function' && !isRegularFile((file as { name?: unknown }).name);
};

/**
 * Whether `path` names a regular file that states its length, through `node:fs`; `false` for anything
 * else, a path that names nothing, and a runtime with no `node:fs` to ask.
 */
const isRegularFile = (path: unknown): boolean => {
  const statSync = nodeFs()?.statSync;
  if (!statSync || (typeof path !== 'string' && !(path instanceof URL))) return false;
  try {
    const stats = statSync(path);
    return stats.isFile() && Number(stats.size) > 0;
  } catch {
    return false;
  }
};

/** The events a caller listens to when it reads a stream or waits for it to finish. */
const STREAM_USE_EVENTS = ['data', 'readable', 'end', 'close'];

/**
 * Whether nothing has read `stream`, is reading it or waits for it to finish: not destroyed, no byte
 * read, not flowing or paused by a consumer, and no `data`, `readable`, `end` or `close` listener. A
 * stream the caller is already reading (piped to a hasher, counted for a progress bar) must reach its
 * end for that reader, and one the caller waits on (`stream.finished`, an `end` handler that deletes a
 * temporary file) must end as it would have; reopening the file and closing the stream would do
 * neither. A stream opened with `{ signal }` carries the same listeners (Node wires the signal through
 * `finished`), so it is read into memory too: the upload call's own `signal` option aborts it without.
 */
const untouched = (stream: NodeReadStream): boolean =>
  stream.destroyed !== true &&
  stream.readableDidRead !== true &&
  !(typeof stream.bytesRead === 'number' && stream.bytesRead > 0) &&
  (stream.readableFlowing === null || stream.readableFlowing === undefined) &&
  (typeof stream.listenerCount !== 'function' ||
    STREAM_USE_EVENTS.every((event) => stream.listenerCount?.(event) === 0));

/** The stream methods a subclass or an instance could change what a read stream produces through. */
const READ_PATH_METHODS = ['_read', '_construct', 'push', 'unshift', 'emit', 'read', 'on', 'addListener'];

/**
 * Whether `stream` produces exactly what `ReadStream` reads from its file: no subclass between it and
 * `ReadStream.prototype` defines anything but `constructor` and `open` (graceful-fs's subclass
 * overrides `open` alone), and the instance carries none of {@link READ_PATH_METHODS} of its own.
 */
const readsLikeReadStream = (
  stream: object,
  ReadStream: abstract new (...args: never[]) => unknown,
): boolean => {
  const base = ReadStream.prototype as Record<string, unknown>;
  const own = stream as Record<string, unknown>;
  /**
   * Whether the instance carries a read-path method of its own. An own `emit` that is the inherited one
   * is what Node and Bun leave once a legacy `open` finished, so it does not count.
   */
  const changed = (name: string) =>
    Object.hasOwn(stream, name) && !(name === 'emit' && own[name] === base[name]);
  if (READ_PATH_METHODS.some(changed)) return false;
  for (
    let proto = Object.getPrototypeOf(stream) as object | null;
    proto !== (base as object);
    proto = Object.getPrototypeOf(proto)
  ) {
    if (proto === null) return false;
    const own = [...Object.getOwnPropertyNames(proto), ...Object.getOwnPropertySymbols(proto)];
    if (own.some((key) => key !== 'constructor' && key !== 'open')) return false;
  }
  return true;
};

/** The slice of `node:fs` {@link openReadStreamAsBlob} uses. */
type NodeFs = {
  readonly openAsBlob?: (path: unknown) => Promise<Blob>;
  readonly ReadStream?: abstract new (...args: never[]) => unknown;
  readonly statSync?: (path: unknown) => NodeStats;
  readonly fstatSync?: (fd: number) => NodeStats;
};

/** The fields of a Node `fs.Stats` that say which file a path or a descriptor names. */
type NodeStats = {
  isFile(): boolean;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number | bigint;
};

/** The slice of a Node `fs.ReadStream` {@link openReadStreamAsBlob} reads. */
type NodeReadStream = {
  readonly path?: unknown;
  readonly fd?: unknown;
  readonly pending?: unknown;
  readonly destroyed?: unknown;
  readonly start?: unknown;
  readonly end?: unknown;
  readonly bytesRead?: unknown;
  readonly readableDidRead?: unknown;
  readonly readableEncoding?: unknown;
  readonly readableLength?: unknown;
  readonly readableFlowing?: unknown;
  readonly listenerCount?: (event: string) => number;
  readonly once: (event: string, listener: (...args: unknown[]) => void) => unknown;
  readonly on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  readonly off: (event: string, listener: (...args: unknown[]) => void) => unknown;
  readonly destroy: () => void;
};

/**
 * `node:fs`, through `process.getBuiltinModule` so no static import reaches a browser bundle, or
 * `undefined` where the runtime does not hand it out synchronously (Node before 20.16 and 22.3, every
 * browser and edge runtime).
 */
const nodeFs = (): NodeFs | undefined => {
  try {
    const runtime = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    return typeof runtime?.getBuiltinModule === 'function'
      ? (runtime.getBuiltinModule('node:fs') as NodeFs | undefined)
      : undefined;
  } catch {
    // A polyfilled or locked-down `process`: the stream is read into memory instead.
    return undefined;
  }
};

/**
 * An `fs.createReadStream(path)` reopened as a disk-backed `Blob`, or `undefined` to read the stream
 * itself into memory with `toFile`: when `file` is not a Node `fs.ReadStream`, has been read from already
 * (only its remaining bytes are left to send), or does not hold the regular file its path names now.
 *
 * A `Blob` can be read again on a retry and has a length `fetch` sends as `Content-Length`, which a
 * pre-signed object-storage URL requires; the stream has neither. But a `Blob` is opened by path, so
 * the SDK first waits for the stream to open and checks that the descriptor it holds and its path name
 * the same regular file (device and inode) with a stated length. That keeps out everything a path
 * would misread: an archive entry or SFTP stream (not an `fs.ReadStream`), a FIFO, `/dev/stdin` or a
 * process substitution (not a regular file), a `/proc` file (no stated length), a file unlinked or
 * replaced since it was opened, an encoded stream (it sends text), a stream over a custom `fs` (told by
 * the `fs` it keeps), one whose class or instance reads its own way (see `readsLikeReadStream`) or
 * already holds bytes, and one over the caller's own descriptor (it has no path). An Electron renderer
 * reads the stream itself too: see the first check. Waiting for the open also reports a missing file
 * as the stream's own error, which then fails this call rather than crashing the process unheard.
 *
 * Only a stream nothing reads or waits on yet is reopened (see `untouched`): one the caller pipes,
 * reads or listens to for its `end` or `close` is read itself, so it ends as it would have. Once the
 * `Blob` is open the stream is closed, since nothing reads it. On Node the `Blob` reads the file as it was when opened, so
 * a file changed after that (a log still being written) fails the upload, as the SDK's own error; Bun
 * sends the file as it is when the upload reads it.
 */
const openReadStreamAsBlob = async (file: unknown): Promise<SignedUploadContent | undefined> => {
  // An Electron renderer or worker hands out `node:fs`, but its `openAsBlob` makes a Node `Blob` that
  // Chromium's `fetch` and `FormData` do not take; `toFile` makes the page's own `File`.
  if (fetchesLikeABrowser()) return undefined;
  const fs = nodeFs();
  const { openAsBlob, ReadStream, statSync, fstatSync } = fs ?? {};
  if (!openAsBlob || !ReadStream || !statSync || !fstatSync || !(file instanceof ReadStream))
    return undefined;
  const stream = file as NodeReadStream;
  if (!untouched(stream)) return undefined;
  // A stream opened from a path keeps it; one built over the caller's own descriptor (`{ fd }`) has
  // none, and its descriptor, its position in it and whether it closes it are the caller's.
  const path = stream.path;
  if (typeof path !== 'string' && !(path instanceof URL) && !(path instanceof Uint8Array)) return undefined;
  if (stream.pending === true) {
    await new Promise<void>((resolve, reject) => {
      /** The stream opened its file: stop listening for the failure. */
      const opened = () => {
        stream.off('error', failed);
        resolve();
      };
      /** The stream could not open its file: that is this call's failure, before anything is sent. */
      const failed = (error: unknown) => {
        stream.off('open', opened);
        reject(error);
      };
      stream.once('open', opened);
      stream.once('error', failed);
    });
  }
  // Checked once the stream has opened, since its `open` (graceful-fs's overrides it) or anyone else
  // while it waited can change any of them; a class that overrides `open` also has an `emit` of its own
  // from Node and Bun until then, which the open restores.
  if (!untouched(stream)) return undefined;
  // An encoded stream (`{ encoding: 'base64' }`, `setEncoding`) sends the text it decodes to, not the
  // file's bytes, so only the stream itself reads it right.
  if (stream.readableEncoding != null) return undefined;
  // A stream over a custom `fs` reads through it (a decrypting layer, say), which a path read would
  // skip. Node and Bun keep the stream's `fs` under an internal `kFs` symbol, the runtime's own module
  // by default; a stream that does not show it cannot be told apart, so it is read itself too.
  const ownFs = Object.getOwnPropertySymbols(stream).find((symbol) => symbol.description === 'kFs');
  if (ownFs === undefined || (stream as unknown as Record<symbol, unknown>)[ownFs] !== fs) return undefined;
  // A subclass, or an instance, that reads its own way (one that transforms what it pushes or emits)
  // sends what it produces, and bytes already buffered (`unshift`) were never read from the file.
  if (!readsLikeReadStream(stream, ReadStream)) return undefined;
  if (typeof stream.readableLength === 'number' && stream.readableLength > 0) return undefined;
  const fd = stream.fd;
  if (typeof fd !== 'number') return undefined;
  let heldDev: unknown;
  let heldIno: unknown;
  try {
    const held = fstatSync(fd);
    const named = statSync(path);
    if (!held.isFile() || !named.isFile() || held.dev !== named.dev || held.ino !== named.ino)
      return undefined;
    heldDev = held.dev;
    heldIno = held.ino;
    // A pseudo-file (`/proc`, sysfs) is regular but states no length, which `openAsBlob` would trust.
    if (Number(named.size) === 0) return undefined;
  } catch {
    // The path names nothing now (unlinked since it was opened): the stream still reads the file.
    return undefined;
  }
  let whole: Blob;
  try {
    whole = await openAsBlob(path);
  } catch {
    // Replaced or removed in between: the stream itself still holds the file it opened.
    return undefined;
  }
  // The `Blob` is read by path, so the path must still name the file the stream holds once it is made,
  // not one swapped in under it (a symlink in a shared directory) while it was being opened.
  const opened: OpenedFile = { path, dev: heldDev, ino: heldIno };
  if (!stillNames(opened)) return undefined;
  // `start` and `end` are the stream's own byte range; `end` is inclusive and `Infinity` when unset.
  const start = typeof stream.start === 'number' ? stream.start : 0;
  const end = typeof stream.end === 'number' && Number.isFinite(stream.end) ? stream.end + 1 : undefined;
  const blob = start > 0 || end !== undefined ? whole.slice(start, end) : whole;
  // Checked last as well: a reader the caller attached while the file was being opened as a `Blob`
  // must not have its stream closed under it.
  if (!untouched(stream)) return undefined;
  // Nothing reads the stream from here on, so an error it raises while closing has no one to hear it.
  stream.on('error', () => {});
  stream.destroy();
  return { kind: 'blob', blob, name: getName(file) ?? '', file: opened };
};

/** A file by path and identity: the device and inode the path named when it was opened. */
type OpenedFile = { readonly path: string | URL | Uint8Array; readonly dev: unknown; readonly ino: unknown };

/**
 * Whether `file.path` still names the file it named when it was opened (the same device and inode).
 * A `Blob` reopened by path reads whatever the path names when it is read (Bun reads it as it is then),
 * so the upload asks before every attempt and refuses a file swapped in since, rather than sending it.
 */
const stillNames = (file: OpenedFile): boolean => {
  const statSync = nodeFs()?.statSync;
  if (!statSync) return false;
  try {
    const now = statSync(file.path);
    return now.dev === file.dev && now.ino === file.ino;
  } catch {
    return false;
  }
};

/**
 * A `Response` to stream through once, or `undefined` when `file` is not one or cannot be streamed.
 *
 * Streamed only when every byte count is known up front: a pre-signed object-storage URL refuses a
 * chunked body, so the upload must carry `Content-Length`, and it is the `Content-Length` of the
 * response's own bytes only when no `Content-Encoding` was decoded away. And only where `fetch` is
 * known to send a stream body with the length it is given ({@link streamsRequestBodies}); elsewhere
 * the body is read into a `Blob` instead.
 */
const streamedResponse = (file: unknown): SignedUploadContent | undefined => {
  if (typeof Response === 'undefined' || !(file instanceof Response) || !streamsRequestBodies())
    return undefined;
  // A locked body already has a reader the SDK cannot take over; `toFile` reports that before any request.
  if (file.body === null || file.bodyUsed || file.body.locked) return undefined;
  const encoding = file.headers.get('content-encoding');
  if (encoding !== null && encoding.trim().toLowerCase() !== 'identity') return undefined;
  const declared = file.headers.get('content-length')?.trim() ?? '';
  if (!/^\d+$/.test(declared)) return undefined;
  const length = Number(declared);
  if (!Number.isSafeInteger(length)) return undefined;
  return { kind: 'stream', stream: file.body, length, name: responseName(file) };
};

/**
 * The file name a `Response` offers: the last segment of its URL's path, as `toFile` reads it. Never
 * the query string, which on a forwarded pre-signed download holds that URL's signature.
 */
const responseName = (response: Response): string => {
  try {
    return response.url ? (new URL(response.url).pathname.split(/[\\/]/).pop() ?? '') : '';
  } catch {
    return '';
  }
};

/** The runtime globals {@link streamsRequestBodies} and {@link sendsBlobAsStream} read. */
type RuntimeGlobals = {
  readonly process?: {
    readonly versions?: { readonly node?: unknown; readonly bun?: unknown };
    readonly type?: unknown;
  };
  readonly Deno?: unknown;
  readonly EdgeRuntime?: unknown;
  readonly WebSocketPair?: unknown;
  readonly WorkerGlobalScope?: unknown;
};

/**
 * Whether requests go out through a browser's `fetch` though the runtime may report a Node version:
 * a page (an Electron renderer with Node integration included) or a web worker (an Electron worker
 * with Node integration has no `window`, so it is told by `process.type` and the worker global scope).
 */
const fetchesLikeABrowser = (): boolean => {
  const runtime = globalThis as RuntimeGlobals;
  return (
    isRunningInBrowser() ||
    runtime.process?.type === 'renderer' ||
    runtime.process?.type === 'worker' ||
    runtime.WorkerGlobalScope !== undefined
  );
};

/**
 * Whether this runtime's own `fetch` sends a stream body with the `Content-Length` it is given: Node's
 * and Bun's do. A browser's (see {@link fetchesLikeABrowser}) drops the length and streams a request
 * body only over HTTP/2; a workerd runtime (which exposes `WebSocketPair` and can report a Node version
 * under its Node compatibility flag), edge runtimes, Deno and the rest are not relied on.
 */
const streamsRequestBodies = (): boolean => {
  const runtime = globalThis as RuntimeGlobals;
  if (runtime.EdgeRuntime !== undefined || runtime.WebSocketPair !== undefined) return false;
  if (fetchesLikeABrowser() || runtime.Deno !== undefined) return false;
  return typeof runtime.process?.versions?.node === 'string';
};

/**
 * Whether a `Blob` body is sent as `blob.stream()` rather than as itself: on Node only, whose `fetch`
 * (undici) reads a `Blob` body whole into memory before sending it, even one backed by a file on the
 * disk. Bun's `fetch` already sends a file-backed `Blob` from the disk, so it gets the `Blob`.
 *
 * Node's own `fetch` is assumed: a global `fetch` replaced by a library that cannot send a stream body
 * would not be told apart, but the usual places for one carry the upload only as a `Blob`
 * (`sendsThroughPlatformFetch`): a declared transport, and the client's `fetch` option where uploads
 * go through the client. An isolated client's undeclared `fetch` option never sees the upload.
 */
const sendsBlobAsStream = (): boolean =>
  streamsRequestBodies() && typeof (globalThis as RuntimeGlobals).process?.versions?.bun !== 'string';

/**
 * A one-shot stream read into a `Blob`, for a body that must be one (a form part, a declared
 * transport's), failing as the SDK's own error when the stream breaks off.
 */
const streamAsBlob = async (stream: ReadableStream<Uint8Array>): Promise<Blob> => {
  try {
    return await new Response(stream).blob();
  } catch (error) {
    throw unreadableFile(error);
  }
};

/** How long {@link blobReadFailure} waits on a file before treating the failure as the connection's. */
const READ_PROBE_TIMEOUT_MS = 2_000;

/**
 * Why `blob` cannot be read now, or `undefined` when it can: its first byte is read, which a
 * disk-backed `Blob` refuses on Node (`NotReadableError`) once its file changed or went away since it
 * was opened; Bun's reads the file as it is now, so only a file gone away fails there. Asked only after
 * a failed attempt, to tell a file that broke from a connection that did.
 *
 * Bounded, so a read that hangs (a stalled network mount) neither holds the call nor outlives the
 * caller's abort: past {@link READ_PROBE_TIMEOUT_MS}, or once `signal` fires, it answers `undefined`
 * and the failure is handled as the connection's.
 */
const blobReadFailure = async (blob: Blob, signal: AbortSignal | undefined): Promise<unknown> => {
  const probe = blob
    .slice(0, 1)
    .arrayBuffer()
    .then(
      () => undefined,
      (error: unknown) => error ?? new Error('The file could not be read.'),
    );
  return withinDeadline(probe, undefined, READ_PROBE_TIMEOUT_MS, signal);
};

/**
 * `work`'s value, or `fallback` once `timeoutMs` passes (no deadline when it is `undefined`) or
 * `signal` fires, whichever is first; `onGiveUp` runs when the fallback wins. The timer and the
 * listener are removed either way. A `work` that loses is left to settle on its own, so its rejection
 * must already be handled.
 */
const withinDeadline = async <T>(
  work: Promise<T>,
  fallback: T,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  onGiveUp?: () => void,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp: (() => void) | undefined;
  const gaveUp = new Promise<T>((resolve) => {
    /** The deadline passed or the caller aborted: answer the fallback, and let the caller react. */
    giveUp = () => {
      onGiveUp?.();
      resolve(fallback);
    };
    if (timeoutMs !== undefined) timer = setTimeout(giveUp, timeoutMs);
    if (signal?.aborted) giveUp();
    else signal?.addEventListener('abort', giveUp, { once: true });
  });
  try {
    return await Promise.race([work, gaveUp]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (giveUp) signal?.removeEventListener('abort', giveUp);
  }
};

/** What one upload attempt's streamed body leaves behind for the attempt to read once it settles. */
type AttemptBodyState = {
  /** An error reading the body's source mid-send: the file, not the upload host, failed. */
  error?: unknown;
  /** Cancels the body's source, for an attempt that failed before `fetch` read or cancelled it. */
  release?: () => void;
};

/**
 * A stream that hands on `source`'s chunks and records in `failure` an error reading it, so the upload
 * can tell a file that could not be read from a connection the upload host dropped: the first is the
 * caller's to fix and would fail every retry the same way.
 *
 * It also leaves in `failure.release` a way to cancel `source` once the attempt has failed. `fetch`
 * does not always do that itself: when the connection to the upload host cannot be opened, or the host
 * answers before reading the body, nothing may ever read or cancel it, and `source` (a forwarded
 * download's body, say) would hold its own connection open, stalled, until it is garbage-collected.
 */
const trackedBody = (
  source: ReadableStream<Uint8Array>,
  failure: AttemptBodyState,
): ReadableStream<Uint8Array> => {
  const reader = source.getReader();
  failure.release = () => {
    // Nothing waits on it; a source already read to its end has nothing left to cancel.
    reader.cancel().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        failure.error = error;
        controller.error(error);
        return;
      }
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
};

/**
 * Sends a file to the pre-signed URL an initiating request returned, resolving once the upload host
 * answers with a success status.
 *
 * The request is built from scratch rather than through the client's request pipeline, because that
 * pipeline would add the client's credentials: its headers carry the API key or bearer token, its
 * query may carry query-string auth, and its default headers and the rest of its `fetchOptions` are
 * the caller's to send to *this API*, not to whatever host the URL names. So the SDK puts exactly
 * three things on the upload: the file, `Content-Type` plus the headers the initiating response itself
 * names, and the caller's abort signal. From the client it reuses the timeout, the retry budget and
 * the transport fields of `fetchOptions` (see {@link TRANSPORT_FIELDS}), so a caller who
 * reaches the internet only through a proxy or a custom CA set there can still upload; those
 * transport objects run as the caller built them. Not its `fetch`: a custom `fetch` option or a
 * compatibility profile's `HTTPClient` may add credentials of its own, so the upload goes through the
 * platform's `fetch`, unless the caller has declared theirs a transport with
 * {@link signedUploadTransport}.
 *
 * The URL must be `https:` (or `http:` to a loopback host) without a user name or password; anything
 * else — a `file:` or `data:` URL, plain `http:` that would send the file and its signature in
 * cleartext, or a `user:password@` credential — is refused before a request is made, since it came
 * from a response rather than from the caller. A redirect from the
 * upload host is not followed either: it would re-send the file and the named headers to a host the
 * API's response did not name. (That holds for the redirects `fetch` follows; a reused dispatcher that
 * follows them itself is the caller's, see {@link TRANSPORT_FIELDS}.)
 *
 * Retries follow the client's policy — connection errors, timeouts, 408, 409, 429 and 5xx, an
 * `x-should-retry` answer either way, and a `Retry-After`/`retry-after-ms` wait up to a minute before
 * falling back to exponential backoff — which is safe because a `Blob` is read again from its start on
 * every attempt: on Node and in browsers each sends the same bytes, a file that changed failing the
 * attempt instead, while Bun sends a file as it is when the attempt reads it. A one-shot stream (see {@link readSignedUploadFile}) is
 * sent once, without retries: a second attempt would find it already read.
 *
 * On Node and Bun, through the platform `fetch`, a binary upload is not held in memory whole: a
 * one-shot stream goes out as itself with its `Content-Length`, and a `Blob` on Node as a fresh
 * `blob.stream()` with its `Content-Length`, while Bun is handed the `Blob`, which it sends from its
 * source. A browser, worker, Deno or workerd `fetch` is handed the `Blob` as it is, and so is a
 * declared transport, or the client's `fetch` option where uploads go through the client. See {@link SignedUploadContent}. The retry count is the
 * client's `maxRetries` (or the call's); a compatibility profile's `retries: { strategy: 'none' }` turns
 * retrying off, though its backoff intervals and status codes are not applied to the upload.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export async function uploadToSignedURL(
  client: Gumlet,
  initiated: unknown,
  spec: SignedUploadSpec,
  content: SignedUploadContent,
  options?: RequestOptions,
  parts?: SignedUploadInParts,
): Promise<void> {
  // A file that goes in parts never uses the single upload's URL, which the response may still name.
  if (parts && goesInParts(content, parts.plan)) return uploadInParts(client, content, parts, options);
  const url = signedUploadURL(initiated, spec.urlField);
  await sendSignedUpload(
    client,
    url,
    namedUploadHeaders(initiated, spec.headersField),
    spec,
    content,
    options,
  );
}

/** The string headers the value at `path` names (the initiating response's, or one per-file item's). */
const namedUploadHeaders = (value: unknown, path: readonly string[] | undefined): Record<string, string> => {
  const headers: Record<string, string> = {};
  if (!path) return headers;
  const named = readSignedUploadField(value, path);
  if (named !== null && typeof named === 'object') {
    for (const [name, header] of Object.entries(named)) {
      if (typeof header === 'string') headers[name] = header;
    }
  }
  return headers;
};

/**
 * How one request to an upload host is sent: the single upload's verb and body shape, or a part's,
 * which is a raw `PUT` with no `Content-Type` at all (`contentType: null`).
 */
type UploadRequest = Pick<SignedUploadSpec, 'method' | 'body' | 'multipartField'> & {
  readonly contentType?: string | null;
};

/**
 * Sends `content` to `target` with the upload's retries, timeout, redirect refusal and URL rules (see
 * {@link uploadToSignedURL}), resolving with the success response's headers. `target` is the URL, or a
 * function that returns the one each attempt goes to: a part is signed again before every retry,
 * since the URL it was signed for may have expired.
 */
async function sendSignedUpload(
  client: Gumlet,
  target: string | ((attempt: number) => Promise<string>),
  headers: Record<string, string>,
  spec: UploadRequest,
  content: SignedUploadContent,
  options?: RequestOptions,
): Promise<Headers> {
  if (content.kind === 'chunks') {
    // Only a multipart upload reads a file of unknown size, and it sends it in parts.
    throw new GumletError('A file of unknown size can only be sent in parts.');
  }

  // What each attempt sends. A fresh body each time, since a stream is used up by the attempt that
  // sends it; `oneShot` marks the one body that cannot be made again.
  let attemptBody: (failure: AttemptBodyState) => Blob | FormData | ReadableStream<Uint8Array>;
  let streamed = false;
  let oneShot = false;
  // A `Blob` sent as itself (in a form, through a caller's `fetch`, or on a runtime that is not Node):
  // the transport reads it out of the SDK's sight, so a failed attempt asks it directly whether it can
  // still be read (see `blobReadFailure`).
  let sentBlob: Blob | undefined;
  // Resolved once, before the body is chosen: a missing global `fetch` fails every attempt alike rather
  // than being retried, and the body is chosen for the `fetch` that sends it, even if `client.fetch` is
  // replaced while the upload runs.
  let uploadFetch: Fetch;
  try {
    uploadFetch = uploadTransport(client.fetch);
  } catch {
    throw new GumletError(
      "Uploading a file needs a global `fetch`; the client's `fetch` option carries uploads only once declared with `signedUploadTransport(fetch)`. Polyfill it with `globalThis.fetch = fetch`.",
    );
  }
  // A caller's `fetch` (a declared transport, or the client's own when uploads go through the client)
  // may not take a stream body, so it is only ever handed a `Blob` (or a form of one).
  const callerFetch = !isPlatformFetch(uploadFetch);
  if (spec.body === 'multipart') {
    // `fetch` writes the multipart `Content-Type` with its boundary; a named one would break it.
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'content-type') delete headers[name];
    // A form part needs a `Blob`: `readSignedUploadFile` reads a multipart file into one, so only a
    // one-shot stream handed in some other way is read here.
    const part = content.kind === 'blob' ? content.blob : await streamAsBlob(content.stream);
    sentBlob = part;
    const form = new FormData();
    form.append(spec.multipartField ?? 'file', part, content.name || 'file');
    attemptBody = () => form;
  } else {
    // A header the initiating response names wins: a pre-signed URL can sign the type it was issued for.
    // A part states none (`null`): it is a slice of the file, and its URL was signed without one.
    if (
      spec.contentType !== null &&
      !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
    ) {
      const intrinsic = content.kind === 'blob' ? content.blob.type : '';
      headers['Content-Type'] = spec.contentType ?? (intrinsic || DEFAULT_CONTENT_TYPE);
    }
    const source: SignedUploadContent =
      content.kind === 'stream' && callerFetch
        ? { kind: 'blob', blob: await streamAsBlob(content.stream), name: content.name }
        : content;
    // A new `blob.stream()` for each attempt; see `sendsBlobAsStream`.
    const streamBlob = source.kind === 'blob' && !callerFetch && sendsBlobAsStream();
    if (source.kind === 'stream' || streamBlob) {
      // `fetch` sends a stream chunked unless it is told the length, and a pre-signed object-storage
      // URL refuses a chunked body. The length is the body's own, whatever the response named.
      for (const name of Object.keys(headers))
        if (name.toLowerCase() === 'content-length') delete headers[name];
      headers['Content-Length'] = String(source.kind === 'stream' ? source.length : source.blob.size);
      streamed = true;
    }
    if (source.kind === 'stream') {
      const stream = source.stream;
      oneShot = true;
      attemptBody = (failure) => trackedBody(stream, failure);
    } else {
      const blob = source.blob;
      if (!streamBlob) sentBlob = blob;
      attemptBody = streamBlob ? (failure) => trackedBody(blob.stream(), failure) : () => blob;
    }
  }

  // A header value the response named can be one `fetch` rejects (a CR/LF in it, say). That is the
  // same on every attempt, so it is reported once here rather than retried with backoff.
  try {
    new Headers(headers);
  } catch (error) {
    throw new GumletError(
      `The upload headers the response named are not valid HTTP headers: ${castToError(error).message}`,
    );
  }

  // Read, never forwarded: the call's own deadline and abort signal, under either spelling the options
  // type may use (`timeout`/`signal`, or a compatibility profile's `timeoutMs`/`fetchOptions.signal`).
  const callOptions = (options ?? {}) as Record<string, unknown>;
  // A compatibility profile's retry policy (the call's `retries`, else the client's `retryConfig`)
  // replaces the retry count: `{ strategy: 'none' }` must turn the upload's retries off too.
  const retryPolicy = (callOptions['retries'] ??
    (client as unknown as { _options?: { retryConfig?: unknown } })._options?.retryConfig) as
    | { strategy?: unknown }
    | undefined;
  const maxRetries =
    oneShot || retryPolicy?.strategy === 'none' ? 0 : (options?.maxRetries ?? client.maxRetries);
  const timeout =
    (typeof callOptions['timeout'] === 'number' ? callOptions['timeout'] : undefined) ??
    // A compatibility profile's `timeoutMs`: `0` means "the client's timeout", a negative value means
    // none, which `fetchUpload` reads from a non-positive deadline.
    (typeof callOptions['timeoutMs'] === 'number' && callOptions['timeoutMs'] !== 0
      ? Math.max(0, callOptions['timeoutMs'])
      : undefined) ??
    client.timeout;
  const signal = callAbortSignal(options);
  // The bags every other request merges into its `fetch` init, in the same order.
  const transport = pickFetchOptions([client.fetchOptions, callOptions['fetchOptions']], TRANSPORT_FIELDS);
  for (let attempt = 0; ; attempt += 1) {
    const retriesRemaining = maxRetries - attempt;
    const url = typeof target === 'string' ? target : await target(attempt);
    // A file reopened by path is read by path, so a file swapped in under it is refused, not sent.
    if (content.kind === 'blob' && content.file && !stillNames(content.file)) {
      throw new GumletError(
        'The file to upload was replaced or removed after it was opened, so it was not sent.',
      );
    }
    // Set when the file itself could not be read mid-send, and with a way to cancel the body's source
    // (see `trackedBody`).
    const sourceFailure: AttemptBodyState = {};
    // The attempt's own: aborting it after the answer arrived ends reading that answer, too.
    const attemptController = new AbortController();
    // The attempt's deadline runs from here, through reading a refusal's answer.
    const attemptStarted = Date.now();
    let response: Response;
    try {
      response = await fetchUpload(
        uploadFetch,
        url,
        // A fresh headers object each attempt, so a declared `fetch` that edits `init.headers` in place
        // cannot carry the edit into the retry.
        // `duplex: 'half'` is what Node and Deno require of a stream body; other bodies leave it out.
        {
          ...transport,
          method: spec.method,
          headers: { ...headers },
          body: attemptBody(sourceFailure),
          ...(streamed ? { duplex: 'half' } : {}),
        },
        timeout,
        signal,
        attemptController,
      );
    } catch (error) {
      sourceFailure.release?.();
      if (signal?.aborted) throw new APIUserAbortError();
      // The file, not the upload host: a file changed or removed since it was opened, or a forwarded
      // download that broke off. Every retry would fail alike, and the remedy is the caller's, so it is
      // the SDK's own error rather than a connection error recorded against the upload host.
      const unreadable =
        sourceFailure.error ?? (sentBlob ? await blobReadFailure(sentBlob, signal) : undefined);
      // The probe gives up when the caller aborts; that is still an abort, not the upload host's failure.
      if (signal?.aborted) throw new APIUserAbortError();
      if (unreadable !== undefined) {
        throw new GumletError(
          `The file to upload could not be read while it was being sent: ${castToError(unreadable).message}`,
        );
      }
      // undici reports a connect timeout as `TypeError: fetch failed` with the timeout on `cause`.
      const cause = (error as { cause?: unknown } | null)?.cause;
      // A body shorter or longer than the `Content-Length` it went out with (a forwarded download whose
      // `Content-Length` was wrong): the source's fault, which a retry would repeat, not the host's.
      if ((cause as { code?: unknown } | undefined)?.code === 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH') {
        const mismatch = new GumletError(
          'The file to upload was not the length it stated, so the upload host was sent a short or long body.',
        );
        // Set rather than passed: a compatibility profile's base error takes response metadata second.
        (mismatch as { cause?: unknown }).cause = castToError(error);
        throw mismatch;
      }
      const timedOut = isAbortError(error) || /timed? ?out/i.test(`${String(error)} ${String(cause ?? '')}`);
      if (retriesRemaining > 0) {
        // The backoff wakes on abort too, so a cancelled upload ends now rather than after the delay.
        await sleep(retryDelay(attempt), signal);
        if (signal?.aborted) throw new APIUserAbortError();
        continue;
      }
      if (timedOut) throw fromUploadHost(new APIConnectionTimeoutError());
      throw fromUploadHost(
        new APIConnectionError({ message: reusedTransportHint(transport), cause: castToError(error) }),
      );
    }
    // A declared `fetch` that followed a redirect despite `redirect: 'manual'` has already re-sent the file
    // to a host the API did not name. The answer it hands back is the last hop's, so it is refused with
    // its own message, as the client's own requests refuse one, rather than called a redirect status.
    if (response.redirected) {
      sourceFailure.release?.();
      await CancelReadableStream(response.body).catch(() => {});
      throw new GumletError(
        "The upload's `fetch` followed a redirect from the upload host although the upload asked it not to. A `fetch` declared with `signedUploadTransport` must honor `redirect: 'manual'`.",
      );
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      sourceFailure.release?.();
      await CancelReadableStream(response.body).catch(() => {});
      throw new GumletError(
        `The upload host answered with a redirect (${response.status || 'opaque'}), which is not followed.`,
      );
    }
    if (response.ok) {
      // Nothing reads the upload host's answer, so release the connection rather than leave it to GC —
      // through the shim, since a polyfilled `fetch` may hand back a Node stream with no `cancel()`.
      await CancelReadableStream(response.body).catch(() => {});
      return response.headers;
    }
    if (retriesRemaining > 0 && shouldRetry(response)) {
      // Not a success: whatever of the body the upload host left unread is not sent again from here.
      sourceFailure.release?.();
      const wait = retryAfterMs(response.headers) ?? retryDelay(attempt);
      // Drain the body so the connection can be reused before the next attempt.
      await CancelReadableStream(response.body).catch(() => {});
      await sleep(wait, signal);
      if (signal?.aborted) throw new APIUserAbortError();
      continue;
    }
    // Read to the same 64 KiB as every other error body: the storage host's answer is no more trusted.
    // Read within what is left of the attempt's timeout and under the caller's abort, as the client
    // keeps one deadline over a request and its error body: a host that sends its status and then
    // stalls must not hold the call open. Aborting the attempt errors the answer's body where the
    // transport passed the signal on; the race ends the wait where it did not (a caller's `fetch` that
    // rebuilds the init without it), leaving that read to its transport.
    const remaining = timeout > 0 ? Math.max(0, timeout - (Date.now() - attemptStarted)) : undefined;
    let text: string;
    try {
      text = await withinDeadline(
        readBodyText(response, MAX_ERROR_BODY_BYTES, 'truncate').catch(
          (error: unknown) => castToError(error).message,
        ),
        '',
        remaining,
        signal,
        () => attemptController.abort(),
      );
    } finally {
      // Released only once the answer is read: ending the body short of its `Content-Length` while the
      // host is still sending it makes undici tear the connection down, and the answer with it.
      sourceFailure.release?.();
    }
    if (signal?.aborted) throw new APIUserAbortError();
    let parsed: Object | undefined;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    // An object store answers with a whole XML document; keep the message to its start, masked as cut
    // text so a userinfo the cut split before its `@` does not print.
    const detail = text.length > 500 ? `${redactErrorMessage(text.slice(0, 500), true)}…` : text;
    throw fromUploadHost(
      APIError.generate(
        response.status,
        parsed,
        `Upload failed: ${detail || response.statusText}`,
        response.headers,
      ),
    );
  }
}

/**
 * What a failed upload carries besides its own error: for a multi-file upload, the keys whose file
 * did not arrive (the one that failed and every one not attempted after it) and the confirm step's
 * error when it failed too; for a multipart upload, the abort step's error when it failed too. Held
 * aside rather than set on the error, as {@link uploadHostErrors} is, so the error classes and what
 * they serialize to stay the same.
 */
export type SignedUploadFailure = {
  readonly failedKeys?: readonly string[];
  readonly confirmError?: unknown;
  readonly abortError?: unknown;
};

/** The {@link SignedUploadFailure} recorded for each error a multi-file or multipart upload raised. */
const uploadFailures = new WeakMap<object, SignedUploadFailure>();

/** Records `failure` beside `error` (merged with what is already recorded) and returns the error, for `throw`. */
const withUploadFailure = (error: unknown, failure: SignedUploadFailure): unknown => {
  if (typeof error === 'object' && error !== null) {
    uploadFailures.set(error, { ...uploadFailures.get(error), ...failure });
  }
  return error;
};

/**
 * What a multi-file or multipart upload recorded beside the error it raised, or `undefined` for any
 * other error: the keys whose file did not arrive, and the confirm or abort step's own error when that
 * step failed too. The error itself is the first upload's or part's, so it reads as a single upload's
 * would (see {@link isSignedUploadHostError}).
 */
export const signedUploadFailure = (error: unknown): SignedUploadFailure | undefined =>
  typeof error === 'object' && error !== null ? uploadFailures.get(error) : undefined;

/** The limits a multipart upload is held to; a per-call override is checked against the same numbers. */
export type SignedUploadPartBounds = {
  readonly minPartSize: number;
  readonly maxPartSize: number;
  readonly maxParts: number;
  /** The unit a part size raised to keep a file to `maxParts` is rounded up to. */
  readonly partSizeStep: number;
  readonly minConcurrency: number;
  readonly maxConcurrency: number;
};

/** How a generated multipart upload sends a large file; fixed when the SDK is generated. */
export type SignedUploadPartsSpec = {
  /** Bytes from which a file goes in parts. */
  readonly threshold: number;
  /** Bytes per part but the last, before the part-count rule raises it. */
  readonly partSize: number;
  /** Parts in flight at once. */
  readonly concurrency: number;
  readonly bounds: SignedUploadPartBounds;
  /** The response header a part's upload answers with its ETag in. */
  readonly etagHeader: string;
  /** The verb a part's upload is sent with. */
  readonly partMethod: 'PUT' | 'POST';
  /** The names the method's per-call overrides are read under, off its options. */
  readonly overrides: { readonly partSize: string; readonly concurrency: string };
  /** Wire-name path to the part's upload URL in the sign step's response. */
  readonly urlField: readonly string[];
  /** The complete step's body: `{ <partsField>: [{ <partNumberField>: n, <etagField>: etag }] }`. */
  readonly partsField: string;
  readonly partNumberField: string;
  readonly etagField: string;
};

/**
 * The per-call overrides a multipart upload method takes in its request options, under the names
 * its spec's `overrides` gives (these, as generated today).
 */
export type SignedUploadPartOptions = {
  /**
   * Bytes per part, from the SDK's minimum part size to its maximum, in place of the configured part
   * size: a file of known size that would need more parts than the API allows at it gets larger parts.
   */
  partSize?: number | undefined;
  /** How many parts are sent at once, within the SDK's bounds. */
  partConcurrency?: number | undefined;
};

/**
 * The plan one call sends its file in parts with: `spec` with the call's part size and concurrency (read
 * off its options under `spec.overrides`) applied. An override outside the SDK's bounds, or not a
 * whole number, fails the call before anything is sent.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export const signedUploadPartsPlan = (
  spec: SignedUploadPartsSpec,
  options?: SignedUploadPartOptions,
): SignedUploadPartsSpec => {
  const { bounds, overrides } = spec;
  const given = (options ?? {}) as Record<string, unknown>;
  const partSize = boundedOverride(
    given[overrides.partSize],
    overrides.partSize,
    bounds.minPartSize,
    bounds.maxPartSize,
  );
  const concurrency = boundedOverride(
    given[overrides.concurrency],
    overrides.concurrency,
    bounds.minConcurrency,
    bounds.maxConcurrency,
  );
  return { ...spec, partSize: partSize ?? spec.partSize, concurrency: concurrency ?? spec.concurrency };
};

/** A per-call override, checked to be a whole number from `min` to `max`; `undefined` when not given. */
const boundedOverride = (value: unknown, name: string, min: number, max: number): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new GumletError(`\`${name}\` must be a whole number from ${min} to ${max}.`);
  }
  return value;
};

/**
 * A multipart upload as a generated method hands it to {@link uploadToSignedURL}: the plan, and the
 * three API requests it makes, each through the client's own request pipeline (credentials included,
 * since they go to the API). Each takes the request options to send with, which carry the upload's
 * own abort signal.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export type SignedUploadInParts = {
  readonly plan: SignedUploadPartsSpec;
  /**
   * Reads the path values only the part steps use off the initiating response, once the file goes in
   * parts and before any part is signed: a file sent as one upload never needs them, so their absence
   * must not fail it.
   */
  readonly prepare?: () => void;
  /** Signs part `partNumber` (from 1); the part's upload URL is read off what it resolves to. */
  readonly signPart: (partNumber: number, options: RequestOptions | undefined) => PromiseLike<unknown>;
  /** Assembles the parts: `body` lists every part's number and ETag in part order. */
  readonly complete: (body: unknown, options: RequestOptions | undefined) => PromiseLike<unknown>;
  /** Discards the parts sent so far, once one failed. */
  readonly abort?: (options: RequestOptions | undefined) => PromiseLike<unknown>;
};

/**
 * Whether `content` goes in parts: a file of known size at or above the threshold, or one of unknown
 * size that filled its first part. A stream that ended early takes the single upload.
 */
const goesInParts = (content: SignedUploadContent, plan: SignedUploadPartsSpec): boolean => {
  if (content.kind === 'chunks') return true;
  if (content.kind === 'stream') return content.length >= plan.threshold;
  return content.endedEarly !== true && content.blob.size >= plan.threshold;
};

/**
 * The part size a file of `size` bytes is cut into: the plan's (the call's own override, if given), or
 * larger when that would take more than `maxParts` parts — `ceil(size / maxParts)` rounded up to
 * `partSizeStep`. Never above `maxPartSize`, which a rounded size could pass when that bound is not a
 * multiple of the step: {@link readSignedUploadFile} has refused a file larger than `maxParts` parts of
 * it, so `ceil(size / maxParts)` itself never exceeds the bound.
 */
const effectivePartSize = (size: number, plan: SignedUploadPartsSpec): number => {
  const { maxParts, maxPartSize, partSizeStep } = plan.bounds;
  const needed = Math.ceil(Math.ceil(size / maxParts) / partSizeStep) * partSizeStep;
  return Math.min(Math.max(plan.partSize, needed), maxPartSize);
};

/**
 * How a part's upload is sent: a raw body with no `Content-Type`, with the plan's verb whatever verb the
 * single upload uses.
 */
const partRequest = (plan: SignedUploadPartsSpec): UploadRequest => ({
  method: plan.partMethod,
  body: 'binary',
  contentType: null,
});

/**
 * Sends `content` in parts: each part is signed (an API request), then sent credential-free to the URL
 * that returns, with the single upload's retries, timeout and URL rules, and signed again before every
 * retry. Up to `plan.concurrency` parts are in flight. A part of a `Blob` is a slice of it, read from
 * its source when sent (from the disk for a file reopened by path, under the same checks as a single
 * upload); a part of a stream is read into memory one part at a time, in order, so at most
 * `concurrency` parts are held at once.
 *
 * Each part's ETag (`plan.etagHeader`) is kept byte for byte, and a success without one fails the part.
 * The first part that fails stops new parts from starting and cancels the ones in flight; the abort
 * step is then called when there is one, and the part's error is raised, with the abort's error
 * recorded beside it ({@link signedUploadFailure}) when that failed too. Once every part is sent, the
 * complete step is called with every part's number and ETag in part order.
 */
async function uploadInParts(
  client: Gumlet,
  content: SignedUploadContent,
  upload: SignedUploadInParts,
  options?: RequestOptions,
): Promise<void> {
  const { plan } = upload;
  // Before any part: a path value the part steps need but the response left out fails the call here.
  upload.prepare?.();
  const request = partRequest(plan);
  const size = contentSize(content);
  const partSize = size === undefined ? plan.partSize : effectivePartSize(size, plan);
  const total = size === undefined ? undefined : Math.ceil(size / partSize);
  const source =
    content.kind === 'stream'
      ? byteSource(content.stream)
      : content.kind === 'chunks'
        ? content.source
        : undefined;
  let nextPart = 1;
  // Parts of a stream are read one after another, whichever worker asks: each read waits for the last.
  let reading: Promise<unknown> = Promise.resolve();

  /** The next part to send, or `undefined` once there is none (or the upload stopped). */
  const takePart = (): Promise<
    { readonly partNumber: number; readonly part: SignedUploadContent } | undefined
  > => {
    const turn = reading.then(async () => {
      if (failure.stopped) return undefined;
      const partNumber = nextPart;
      if (total !== undefined && partNumber > total) return undefined;
      if (content.kind === 'blob') {
        nextPart += 1;
        const start = (partNumber - 1) * partSize;
        const blob = content.blob.slice(start, Math.min(start + partSize, content.blob.size));
        return {
          partNumber,
          part: {
            kind: 'blob',
            blob,
            name: content.name,
            ...(content.file ? { file: content.file } : {}),
          } as const,
        };
      }
      const expected = size === undefined ? partSize : Math.min(partSize, size - (partNumber - 1) * partSize);
      const bytes = await (source as ByteSource).read(expected).catch((error: unknown) => {
        throw unreadableFile(error);
      });
      // A read the stop released (see `fail`) is cut short; nothing more is sent.
      if (failure.stopped) return undefined;
      if (size !== undefined && bytes.length < expected) {
        throw new GumletError('The file ended before the length it had when it was opened.');
      }
      // A sized stream that runs past its stated length would otherwise be completed short, the rest
      // cancelled unread: its last part reads one byte further to prove the stream ended there.
      if (source && size !== undefined && partNumber === total) {
        const extra = await source.read(1).catch((error: unknown) => {
          throw unreadableFile(error);
        });
        if (extra.length > 0) {
          throw new GumletError('The file to upload was longer than the length it stated.');
        }
      }
      // A stream of unknown size ends at a part boundary: the parts read so far are the whole file.
      if (bytes.length === 0) return undefined;
      if (partNumber > plan.bounds.maxParts) {
        throw tooManyParts({ ...plan, partSize });
      }
      nextPart += 1;
      return {
        partNumber,
        part: { kind: 'blob', blob: makeFile([bytes], undefined), name: content.name } as const,
      };
    });
    reading = turn.catch(() => {});
    return turn;
  };

  // The parts' own signal: aborted by the caller's, or by the first part that fails, so the parts still
  // in flight end rather than finish. The abort step is sent without it.
  const controller = new AbortController();
  const callSignal = callAbortSignal(options);
  const partOptions = withAbortSignal(options, controller.signal);
  const failure: { stopped: boolean; error?: unknown } = { stopped: false };
  /** Records the upload's first failure and stops it: no new part starts, and those in flight end. */
  const fail = (error: unknown) => {
    if (failure.stopped) return;
    failure.stopped = true;
    // Recorded before the parts in flight are cancelled, so their cancellation is never the error.
    failure.error = error;
    controller.abort();
    // A part still being read from a stream (a stalled download, an idle pipe) ends too, rather than
    // hold the call until its producer sends more.
    source?.release();
  };
  /** Stops the upload when the caller aborts, as a failed part does, even while no part is in flight. */
  const onCallAbort = () => fail(new APIUserAbortError());
  if (callSignal?.aborted) onCallAbort();
  else callSignal?.addEventListener('abort', onCallAbort, { once: true });
  const etags: string[] = [];

  /** Signs and sends one part, then reads its ETag off the answer. */
  const sendPart = async (partNumber: number, part: SignedUploadContent): Promise<string> => {
    /** The URL attempt `attempt` goes to: the part signed afresh, since a retry's URL may have expired. */
    const sign = async (): Promise<string> =>
      signedUploadURL(
        await upload.signPart(partNumber, partOptions),
        plan.urlField,
        `the response that signed part ${partNumber}`,
      );
    const headers = await sendSignedUpload(client, sign, {}, request, part, partOptions);
    const etag = headers.get(plan.etagHeader);
    if (etag === null || etag === '') {
      throw fromUploadHost(
        new GumletError(
          `The upload host answered part ${partNumber} without an \`${plan.etagHeader}\` header, so the upload cannot be completed.`,
        ),
      );
    }
    return etag;
  };

  /** One of up to `concurrency` loops that each take the next part and send it until none is left. */
  const worker = async (): Promise<void> => {
    while (!failure.stopped) {
      let taken: Awaited<ReturnType<typeof takePart>>;
      try {
        taken = await takePart();
      } catch (error) {
        return fail(error);
      }
      if (!taken) return;
      try {
        etags[taken.partNumber - 1] = await sendPart(taken.partNumber, taken.part);
      } catch (error) {
        return fail(error);
      }
    }
  };

  const workers = Math.max(1, Math.min(plan.concurrency, total ?? plan.concurrency));
  try {
    await Promise.all(Array.from({ length: workers }, worker));
  } finally {
    callSignal?.removeEventListener('abort', onCallAbort);
    source?.release();
  }
  // A defensive guard: `onCallAbort` stops the upload for every abort the signal dispatches, so this is
  // for a signal marked aborted without an `abort` event, which then discards the parts too.
  if (!failure.stopped && callSignal?.aborted) fail(new APIUserAbortError());
  if (failure.stopped) {
    if (upload.abort) {
      try {
        await upload.abort(withAbortSignal(options, undefined));
      } catch (abortError) {
        throw withUploadFailure(failure.error, { abortError });
      }
    }
    throw failure.error;
  }
  // Computed keys define own properties, so a field named `__proto__` is sent as a field.
  const body = {
    [plan.partsField]: etags.map((etag, index) => ({
      [plan.partNumberField]: index + 1,
      [plan.etagField]: etag,
    })),
  };
  await upload.complete(body, options);
}

/** The caller's abort signal, under either spelling the options type may use. */
const callAbortSignal = (options: RequestOptions | undefined): AbortSignal | undefined => {
  const callOptions = (options ?? {}) as Record<string, unknown>;
  const fetchSignal = (callOptions['fetchOptions'] as { signal?: AbortSignal | null } | undefined)?.signal;
  return options?.signal ?? fetchSignal ?? undefined;
};

/**
 * `options` with its abort signal replaced by `signal` (or removed), under both spellings the options
 * type may use, so a request sent with them ends when `signal` fires rather than the caller's.
 */
const withAbortSignal = (
  options: RequestOptions | undefined,
  signal: AbortSignal | undefined,
): RequestOptions => {
  const next: Record<string, unknown> = { ...options };
  const fetchOptions = next['fetchOptions'] as Record<string, unknown> | undefined;
  if (fetchOptions && 'signal' in fetchOptions) next['fetchOptions'] = { ...fetchOptions, signal };
  if (signal) next['signal'] = signal;
  else delete next['signal'];
  return next as RequestOptions;
};

/** A stream read in pieces of a chosen length. */
type ByteSource = {
  /** The next `length` bytes, or fewer only once the stream has ended (none at its end). */
  read(length: number): Promise<Uint8Array>;
  /** Puts `bytes` back ahead of the rest, for the next read. */
  unread(bytes: Uint8Array): void;
  /** Lets go of the stream, for an upload that stops before reading it to its end. */
  release(): void;
};

/** A chunk of a stream as bytes: strings as UTF-8, as `toFile` reads them. */
const chunkBytes = async (chunk: unknown): Promise<Uint8Array> => {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return encodeUTF8(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof Blob !== 'undefined' && chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer());
  throw new GumletError(`The file to upload produced a chunk that is not bytes (${typeof chunk}).`);
};

/**
 * A {@link ByteSource} over a web `ReadableStream` or any other async iterable of byte chunks.
 *
 * Releasing it ends a read still waiting on the stream at once, as the end of the stream: an async
 * iterator's `return()` waits behind a pending `next()` (a Node stream's does), so it alone would leave a
 * stalled download or an idle pipe holding the read. A Node stream is destroyed outright, and anything
 * else is cancelled or told to return without being waited on.
 */
const byteSource = (stream: ReadableStream<Uint8Array> | AsyncIterable<unknown>): ByteSource => {
  let next: () => Promise<IteratorResult<unknown>>;
  let close: () => void;
  if (typeof ReadableStream !== 'undefined' && stream instanceof ReadableStream) {
    const reader = stream.getReader();
    next = () => reader.read() as Promise<IteratorResult<unknown>>;
    // Nothing waits on the cancellation; a stream already read to its end has nothing left to cancel.
    close = () => void reader.cancel().catch(() => {});
  } else {
    const iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    next = () => iterator.next();
    const destroy = (stream as { destroy?: unknown }).destroy;
    close =
      typeof destroy === 'function'
        ? () => destroy.call(stream)
        : () => void Promise.resolve(iterator.return?.()).catch(() => {});
  }
  let pending: Uint8Array = new Uint8Array(0);
  let done = false;
  // Ends the one read waiting on the stream, set only while it waits: a promise per read rather than one
  // for the whole stream, which would hold every chunk raced against it until the upload ended.
  let wake: (() => void) | undefined;
  return {
    async read(length) {
      // A part put back whole is handed out as it is, without a copy.
      if (pending.length === length) {
        const whole = pending;
        pending = new Uint8Array(0);
        return whole;
      }
      const out = new Uint8Array(length);
      let filled = 0;
      while (filled < length) {
        if (pending.length === 0) {
          if (done) break;
          const read = next();
          // A read the release outran may still fail later; that failure has no one left to hear it.
          read.catch(() => {});
          const stopped = new Promise<IteratorResult<unknown>>((resolve) => {
            wake = () => resolve({ done: true, value: undefined });
          });
          const result = await Promise.race([read, stopped]);
          wake = undefined;
          if (result.done) {
            done = true;
            break;
          }
          pending = await chunkBytes(result.value);
          continue;
        }
        const take = Math.min(length - filled, pending.length);
        out.set(pending.subarray(0, take), filled);
        filled += take;
        pending = pending.subarray(take);
      }
      // A short last read is copied, so the part does not keep the whole buffer alive.
      return filled === length ? out : out.slice(0, filled);
    },
    unread(bytes) {
      if (pending.length === 0) {
        pending = bytes;
        return;
      }
      const joined = new Uint8Array(bytes.length + pending.length);
      joined.set(bytes);
      joined.set(pending, bytes.length);
      pending = joined;
    },
    release() {
      if (done && pending.length === 0) return close();
      done = true;
      pending = new Uint8Array(0);
      wake?.();
      close();
    },
  };
};

/** The files a multi-file upload method takes: a `Map` from key to file, or a plain object of them. */
export type SignedUploadFileMap = ReadonlyMap<string, Uploadable> | { readonly [key: string]: Uploadable };

/** Each key of a multi-file upload with its file, opened, in the order the keys are sent. */
export type SignedUploadFileContents = readonly (readonly [key: string, content: SignedUploadContent])[];

/**
 * Opens every file of a multi-file upload, before the initiating request, as
 * {@link readSignedUploadFile} opens one: a `Map`'s keys in its insertion order, a plain object's in
 * JavaScript's property order (integer-like keys first, ascending). A file that cannot be opened fails
 * the call, and lets go of the ones already opened. An empty map fails the call too, before any
 * request: an upload of no files would be created and confirmed with nothing in it. So does one input
 * other than a `Blob` given under two keys, which only the first could read.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export async function readSignedUploadFiles(
  files: SignedUploadFileMap,
  client?: Gumlet,
  body: SignedUploadSpec['body'] = 'multipart',
): Promise<SignedUploadFileContents> {
  const entries: readonly (readonly [unknown, unknown])[] =
    files instanceof Map ? [...files.entries()] : Object.entries(files ?? {});
  if (entries.length === 0) throw new GumletError('There are no files to upload: pass at least one.');
  // One stream, `Response` or other one-shot input under two keys would be drained by the first and
  // send nothing for the second, reported as arrived. A `Blob` is read afresh for each, so it may repeat.
  const keyOf = new Map<object, string>();
  for (const [key, file] of entries) {
    if (typeof file !== 'object' || file === null || (typeof Blob !== 'undefined' && file instanceof Blob))
      continue;
    const first = keyOf.get(file);
    if (first !== undefined) {
      throw new GumletError(
        `The same file is given for the keys "${first}" and "${String(key)}": it can be read only once, so pass each key its own.`,
      );
    }
    keyOf.set(file, String(key));
  }
  const contents: (readonly [string, SignedUploadContent])[] = [];
  try {
    for (const [key, file] of entries) {
      if (typeof key !== 'string') {
        throw new GumletError(`Every key of the files to upload must be a string, not ${typeof key}.`);
      }
      if (file === undefined || file === null) {
        throw new GumletError(`No file was given for the key "${key}".`);
      }
      contents.push([key, await readSignedUploadFile(file as Uploadable, client, body)]);
    }
  } catch (error) {
    releaseSignedUploadFiles(contents);
    throw error;
  }
  return contents;
}

/**
 * Lets go of every file {@link readSignedUploadFiles} opened, for a call that fails before the uploads
 * take them; see {@link releaseSignedUploadFile}.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export function releaseSignedUploadFiles(contents: SignedUploadFileContents): void {
  for (const [, content] of contents) releaseSignedUploadFile(content);
}

/** How a generated multi-file upload reads its URLs and sends each file; fixed when the SDK is generated. */
export type SignedUploadFilesSpec = Omit<SignedUploadSpec, 'urlField'> & {
  /** Wire-name path to the array of per-file items in the initiating response. */
  readonly urlsField: readonly string[];
  /** Wire-name path, from one item, to the key it is for. */
  readonly keyField: readonly string[];
  /** Wire-name path, from one item, to that file's upload URL; `headersField` is read off the item too. */
  readonly urlField: readonly string[];
};

/** Whether each key's file arrived, in the order the keys were sent, and the first upload's error. */
export type SignedUploadFilesOutcome = {
  readonly results: readonly { readonly key: string; readonly ok: boolean }[];
  readonly error?: unknown;
};

/**
 * Sends each file of a multi-file upload to the URL the initiating response names for its key.
 *
 * Before any file is sent, the response must list every key the call sent exactly once and no other:
 * a missing, repeated or unknown key fails the call, and so does an item whose URL the single upload
 * would refuse. The files then go one at a time, in key order, each as a single upload (its retries,
 * timeout and URL rules). When one fails the rest are not attempted: the outcome reports that one and
 * every one after it `false`, with the first upload's error, for {@link settleSignedUploadFiles}.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export async function uploadToSignedURLs(
  client: Gumlet,
  initiated: unknown,
  spec: SignedUploadFilesSpec,
  contents: SignedUploadFileContents,
  options?: RequestOptions,
): Promise<SignedUploadFilesOutcome> {
  const targets = signedUploadFileTargets(
    initiated,
    spec,
    contents.map(([key]) => key),
  );
  const results: { readonly key: string; readonly ok: boolean }[] = [];
  let error: unknown;
  let failed = false;
  for (const [key, content] of contents) {
    if (failed) {
      releaseSignedUploadFile(content);
      results.push({ key, ok: false });
      continue;
    }
    const target = targets.get(key) as FileTarget;
    try {
      await sendSignedUpload(client, target.url, target.headers, spec, content, options);
      results.push({ key, ok: true });
    } catch (uploadError) {
      // A one-shot body the failed attempt never took (a header refused before the request) is let go
      // here: the method's own release does not run once the confirm settles the call.
      releaseSignedUploadFile(content);
      failed = true;
      error = uploadError;
      results.push({ key, ok: false });
    }
  }
  return failed ? { results, error } : { results };
}

/** One key's upload URL and the headers its item names. */
type FileTarget = { readonly url: string; readonly headers: Record<string, string> };

/**
 * Each key's upload URL and headers, read off the initiating response's per-file items and checked
 * before any file is sent: the items must name every one of `keys` exactly once and nothing else, and
 * each URL must pass the single upload's rules.
 */
const signedUploadFileTargets = (
  initiated: unknown,
  spec: SignedUploadFilesSpec,
  keys: readonly string[],
): ReadonlyMap<string, FileTarget> => {
  const field = spec.urlsField.join('.');
  const items = readSignedUploadField(initiated, spec.urlsField);
  if (!Array.isArray(items)) {
    throw new GumletError(`Expected the upload response to carry a list of upload URLs in \`${field}\`.`);
  }
  const sent = new Set(keys);
  const targets = new Map<string, FileTarget>();
  for (const item of items) {
    const key = readSignedUploadField(item, spec.keyField);
    if (typeof key !== 'string' || !sent.has(key)) {
      throw new GumletError(
        `The upload response's \`${field}\` names ${typeof key === 'string' ? `the key "${key}", which was not sent` : `an item without a \`${spec.keyField.join('.')}\``}, so no file was uploaded.`,
      );
    }
    if (targets.has(key)) {
      throw new GumletError(
        `The upload response's \`${field}\` names the key "${key}" more than once, so no file was uploaded.`,
      );
    }
    targets.set(key, {
      url: signedUploadURL(item, spec.urlField, `the "${key}" item of \`${field}\``),
      headers: namedUploadHeaders(item, spec.headersField),
    });
  }
  const missing = keys.filter((key) => !targets.has(key));
  if (missing.length > 0) {
    throw new GumletError(
      `The upload response's \`${field}\` has no upload URL for ${missing.map((key) => `"${key}"`).join(', ')}, so no file was uploaded.`,
    );
  }
  return targets;
};

/** Where a multi-file upload's confirm step reports each key's result: `{ <field>: [{ <keyField>: key, <statusField>: ok }] }`. */
export type SignedUploadResultsSpec = {
  readonly field: string;
  readonly keyField: string;
  readonly statusField: string;
};

/**
 * Ends a multi-file upload: calls the confirm step, when there is one, with every key's result
 * (`results`, when the step takes them), whether or not every file arrived, then raises the first
 * upload's error if one failed, recording beside it ({@link signedUploadFailure}) the keys that did not
 * arrive and the confirm step's own error when that failed too. Otherwise resolves to what the
 * confirm step resolved to (`undefined` without one).
 *
 * The confirm step is sent with `options` minus the caller's abort signal, as a parts upload's abort
 * step is: when the call was cancelled, that signal has fired, and the confirm must still tell the API
 * which files arrived.
 *
 * @internal Called by the generated resource methods; its signature is not a stable public API.
 */
export async function settleSignedUploadFiles(
  outcome: SignedUploadFilesOutcome,
  results?: SignedUploadResultsSpec,
  confirm?: (body: unknown, options: RequestOptions | undefined) => PromiseLike<unknown>,
  options?: RequestOptions,
): Promise<unknown> {
  const failedKeys = outcome.results.filter((result) => !result.ok).map((result) => result.key);
  // Computed keys define own properties, so a field named `__proto__` is sent as a field.
  const body = results
    ? {
        [results.field]: outcome.results.map(({ key, ok }) => ({
          [results.keyField]: key,
          [results.statusField]: ok,
        })),
      }
    : undefined;
  if (!('error' in outcome)) return confirm?.(body, options);
  if (confirm) {
    try {
      await confirm(body, withAbortSignal(options, undefined));
    } catch (confirmError) {
      throw withUploadFailure(outcome.error, { failedKeys, confirmError });
    }
  }
  throw withUploadFailure(outcome.error, { failedKeys });
}

/**
 * The message of a connection error an upload ends on after reusing the client's transport fields,
 * or `undefined` (the error's own default) when it reused none.
 *
 * A dispatcher or agent built for this API's host is the likeliest cause of a failure only the upload
 * sees — one from another undici major than the `fetch` it is sent through, or one bound to the API's
 * origin — and nothing in that `fetch`'s error says the SDK passed it, so the message names the
 * fields and the per-call way to send the upload without them. Only the field names: the values may
 * hold a proxy URL with credentials.
 */
const reusedTransportHint = (transport: Record<string, unknown>): string | undefined => {
  const fields = Object.keys(transport);
  if (fields.length === 0) return undefined;
  const dropped = fields.map((field) => `${field}: undefined`).join(', ');
  return `Connection error. The upload reused the client's \`fetchOptions\` ${fields.map((field) => `\`${field}\``).join(', ')}; if that transport cannot reach the upload host, pass \`{ fetchOptions: { ${dropped} } }\` on the call to send the upload without it.`;
};

/**
 * Sends one upload attempt, aborting it after `timeoutMs` (none when that is not positive) or when the
 * caller's `signal` fires. Redirects come back as responses (`redirect: 'manual'`) for the caller to
 * refuse.
 *
 * `uploadFetch` is the platform's `fetch`, or a client `fetch` the caller declared a transport (see
 * {@link uploadTransport}). `init` carries the file, the headers the response named and the client's
 * transport fields alone, never the rest of its `fetchOptions`.
 */
const fetchUpload = async (
  uploadFetch: Fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  controller: AbortController,
): Promise<Response> => {
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(abort, timeoutMs) : undefined;
  // The platform `fetch` honours `signal`, but a declared one is the caller's code and may drop it (an
  // adapter that rebuilds the init from picked fields). Racing the attempt against the signal keeps the
  // timeout and the caller's abort the upload's own whatever the transport does; the rejection is the
  // signal's `AbortError` reason, which the retry loop already reads as a timeout or an abort.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    // A runtime whose `AbortSignal` has no `reason` still gets an `AbortError`, which the retry loop
    // reads as a timeout or an abort rather than a lost connection.
    onAbort = () =>
      reject(
        controller.signal.reason ??
          Object.assign(new Error('The upload was aborted.'), { name: 'AbortError' }),
      );
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  // The race's losing side must not surface as an unhandled rejection, whenever the signal fires.
  aborted.catch(() => {});
  // Wrapped so a declared `fetch` that throws synchronously rejects here and the cleanup below runs.
  // An undefined `this`: `fetch` throws when bound to anything else in browsers and edge runtimes.
  const sent = (async () =>
    uploadFetch.call(undefined, url, { ...init, redirect: 'manual', signal: controller.signal }))();
  try {
    return await Promise.race([sent, aborted]);
  } catch (error) {
    // A response that arrives after the attempt was given up on is never read: release its connection.
    sent.then(
      (late) => CancelReadableStream(late?.body).catch(() => {}),
      () => {},
    );
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
};

/**
 * Reads and validates an upload URL off `initiated` (the initiating response, one of its per-file
 * items, or a part's sign response, named in errors as `source`), refusing a missing value, one that is
 * not `https:` (see `isLoopback`), and one that carries a user name or password.
 */
const signedUploadURL = (
  initiated: unknown,
  path: readonly string[],
  source = 'the upload response',
): string => {
  const value = readSignedUploadField(initiated, path);
  if (typeof value !== 'string' || value.length === 0) {
    throw new GumletError(`Expected ${source} to carry an upload URL in \`${path.join('.')}\`.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new GumletError(`The upload URL in \`${path.join('.')}\` is not an absolute URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GumletError(`Refusing to upload to a ${parsed.protocol} URL; expected https:.`);
  }
  if (parsed.protocol === 'http:' && !isLoopback(parsed.hostname)) {
    throw new GumletError('Refusing to upload over plain http:; expected an https: URL.');
  }
  // `user:password@` is a credential the response put in the URL: Node's and browsers' `fetch` refuse
  // it with a `TypeError` the retry loop would read as a lost connection, and another runtime or a
  // declared `fetch` could send it on. Refused once here instead; the error names origin and
  // path, which never hold either part.
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GumletError(
      `Refusing to upload to ${parsed.origin}${parsed.pathname}: the URL carries a user name or password.`,
    );
  }
  return parsed.toString();
};

/**
 * Whether `hostname` is this machine: exactly `localhost`, `127.0.0.1` or `::1`, the loopback hosts
 * the CLI's OAuth runtime accepts plain `http:` for. A `*.localhost` name is not one: not every
 * resolver sends it to loopback.
 */
const isLoopback = (hostname: string): boolean =>
  ['localhost', '127.0.0.1', '::1'].includes(hostname.toLowerCase().replace(/^\[|\]$/g, ''));

/** Whether the client itself would retry this response: `x-should-retry` first, then its statuses. */
const shouldRetry = (response: Response): boolean => {
  const header = response.headers.get('x-should-retry');
  if (header === 'true') return true;
  if (header === 'false') return false;
  const status = response.status;
  return status === 408 || status === 409 || status === 429 || status >= 500;
};

/** The wait a `retry-after-ms` or `Retry-After` header asks for, when it is a sane one (under a minute). */
const retryAfterMs = (headers: Headers): number | undefined => {
  const millis = Number.parseFloat(headers.get('retry-after-ms') ?? '');
  if (Number.isFinite(millis) && millis > 0 && millis < 60_000) return millis;
  const retryAfter = headers.get('retry-after');
  if (!retryAfter) return undefined;
  const seconds = Number.parseFloat(retryAfter);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(wait) && wait > 0 && wait < 60_000 ? wait : undefined;
};

/** Exponential backoff with jitter: 0.5s, 1s, 2s, … capped at the client's ceiling. */
const retryDelay = (attempt: number): number =>
  Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS) * (1 - Math.random() * 0.25);
