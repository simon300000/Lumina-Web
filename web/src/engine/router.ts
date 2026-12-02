// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A small version of FastAPI's `APIRouter`.
 *
 *   export const router = new APIRouter("/api/session");
 *
 *   router.post("/heartbeat", { body: SessionRequest, response: SessionHeartbeatResponse }, ({ body }) => {
 *     …
 *     return { expires_at: "…" };
 *   });
 *
 * Then add the router to `api/app.ts`, in the same order as upstream. Routes are matched in order.
 */
import { ValidationError, type Infer, type Loc, type Schema, type ValidationIssue } from "./schema";
import { type EngineRequest, HTTPException, HttpResponse, jsonResponse, type FormEntry } from "./http";
import { JSONDecodeError, RecursionError, ValueError } from "./errors";
import { PyFloat, pyJsonLoads } from "../lib/python_json";

type Params = Record<string, Schema<unknown>>;
type Values<P> = P extends Params ? { [K in keyof P]: Infer<P[K]> } : Record<string, never>;

export interface RouteOptions<
  Path extends Params = Params,
  Query extends Params = Params,
  Header extends Params = Params,
  Form extends Params = Params,
  Body extends Schema<unknown> = Schema<unknown>,
> {
  /** Path parameters. Those not listed here are strings. */
  path?: Path;
  query?: Query;
  /** Header parameters. `x_name` reads the `x-name` header, like `Header()`. An alias can be used directly. */
  headers?: Header;
  /** `Form()` and `File()` parameters. */
  form?: Form;
  /** The JSON body. It cannot be combined with `form`. */
  body?: Body;
  /** Status of a plain result (default 200). */
  status?: number;
  /** Response model: checks the result, adds defaults and removes other fields. */
  response?: Schema<unknown>;
  /** `dependencies=[Depends(…)]`: runs before the parameters are checked. */
  dependencies?: ((request: EngineRequest) => void | Promise<void>)[];
}

export interface RouteContext<Path, Query, Header, Form, Body> {
  request: EngineRequest;
  path: Path;
  query: Query;
  headers: Header;
  form: Form;
  body: Body;
}

type Handler<C> = (context: C) => unknown;
type AnyHandler = Handler<RouteContext<never, never, never, never, never>>;

/** FastAPI `RequestValidationError`, returned as 422. */
export class RequestValidationError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super("Request validation failed");
  }
}

interface Route {
  method: string;
  path: string;
  pattern: RegExp;
  names: string[];
  options: RouteOptions;
  handler: AnyHandler;
}

function compilePath(path: string): { pattern: RegExp; names: string[] } {
  const names: string[] = [];
  const source = path.replace(/\{(\w+)(:path)?\}|[.*+?^${}()|[\]\\]/g, (match, name?: string, wildcard?: string) => {
    if (name === undefined) return `\\${match}`;
    names.push(name);
    return wildcard ? "(.*)" : "([^/]+)";
  });
  return { pattern: new RegExp(`^${source}$`, "s"), names };
}

type RouteMethod = <
  Path extends Params | undefined = undefined,
  Query extends Params | undefined = undefined,
  Header extends Params | undefined = undefined,
  Form extends Params | undefined = undefined,
  Body extends Schema<unknown> | undefined = undefined,
>(
  path: string,
  options: Omit<RouteOptions, "path" | "query" | "headers" | "form" | "body"> & {
    path?: Path;
    query?: Query;
    headers?: Header;
    form?: Form;
    body?: Body;
  },
  handler: Handler<RouteContext<
    Path extends Params ? Values<Path> & Record<string, string> : Record<string, string>,
    Values<Query>,
    Values<Header>,
    Values<Form>,
    Body extends Schema<infer T> ? T : undefined
  >>,
) => void;

export class APIRouter {
  readonly routes: Route[] = [];

  constructor(private readonly prefix = "") {}

  private add(method: string, path: string, options: RouteOptions, handler: AnyHandler): void {
    if (options.body && options.form) throw new Error(`${path}: use either body or form`);
    const fullPath = this.prefix + path;
    this.routes.push({ method, path: fullPath, ...compilePath(fullPath), options, handler });
  }

  private route(method: string): RouteMethod {
    return (path, options, handler) =>
      this.add(method, path, options as RouteOptions, handler as unknown as AnyHandler);
  }

  readonly get = this.route("GET");
  readonly post = this.route("POST");
  readonly put = this.route("PUT");
  readonly patch = this.route("PATCH");
  readonly delete = this.route("DELETE");

  /** Add all routes of another router, with this router's prefix. */
  include(router: APIRouter): void {
    for (const route of router.routes) this.add(route.method, route.path, route.options, route.handler);
  }
}

const MISSING = Symbol("missing");

function validateParam(
  schema: Schema<unknown>,
  value: unknown,
  loc: Loc,
  issues: ValidationIssue[],
): unknown {
  if (value === MISSING) {
    if (schema.hasDefault) return schema.defaultValue();
    issues.push({ type: "missing", loc, msg: "Field required" });
    return undefined;
  }
  const result = schema.safeParse(value, loc);
  if (result.issues !== null) issues.push(...result.issues);
  return result.value;
}

function validateParams(
  params: Params | undefined,
  location: string,
  getAll: (name: string) => unknown[],
  issues: ValidationIssue[],
  alias: (name: string) => string = (name) => name,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(params ?? {})) {
    const received = getAll(alias(name));
    // For a repeated scalar parameter, Starlette returns the last value.
    const value = received.length === 0 ? MISSING : schema.isSequence ? received : received.at(-1);
    values[name] = validateParam(schema, value, [location, alias(name)], issues);
  }
  return values;
}

function isEmptyFile(value: unknown): boolean {
  return value instanceof File && value.name === "" && value.size === 0;
}

function formValues(entries: FormEntry[], name: string, isSequence: boolean): unknown[] {
  const values: unknown[] = entries.filter(([key]) => key === name).map(([, value]) => value);
  if (isSequence) return values.filter((value) => !isEmptyFile(value));
  // An empty text field or file input means that no value was sent.
  const last = values.at(-1);
  return values.length === 0 || last === "" || isEmptyFile(last) ? [] : [last];
}

async function readBodyText(request: EngineRequest): Promise<string> {
  if (request.body === null || request.body.kind === "form") return "";
  return request.body.kind === "text" ? request.body.text : request.body.blob.text();
}

async function readJson(request: EngineRequest): Promise<unknown> {
  const text = await readBodyText(request);
  if (text === "") return MISSING;
  const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  // FastAPI passes other content types on as bytes, which no model accepts.
  if (!/^application\/(.+\+)?json$/.test(contentType)) return new TextEncoder().encode(text);
  try {
    // Like `json.loads` of the body bytes: NaN, Infinity and large integers are accepted, and a UTF-8 BOM is removed.
    return pyJsonLoads(text.startsWith("\ufeff") ? text.slice(1) : text);
  } catch (error) {
    if (error instanceof JSONDecodeError) {
      throw new RequestValidationError([{ type: "json_invalid", loc: ["body", error.pos], msg: "JSON decode error" }]);
    }
    // Too deep, or an integer with too many digits.
    if (error instanceof RecursionError || error instanceof ValueError) {
      throw new HTTPException(400, "There was an error parsing the body");
    }
    throw error;
  }
}

/**
 * After validation, values of `Any` fields become plain JavaScript numbers, as `JSON.parse` would give them, so that
 * handlers do not see `PyFloat` or `bigint`. Objects are changed in place, so model objects stay the same.
 */
function plainNumbers(value: unknown, seen = new Set<object>()): unknown {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      value[index] = plainNumbers(item, seen);
    });
  } else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
    for (const [key, item] of Object.entries(value)) {
      const plain = plainNumbers(item, seen);
      if (plain !== item) Object.defineProperty(value, key, { value: plain, writable: true, enumerable: true, configurable: true });
    }
  }
  return value;
}

async function callRoute(route: Route, match: RegExpExecArray, request: EngineRequest): Promise<HttpResponse> {
  const { options } = route;
  const formEntries = options.form && request.body?.kind === "form" ? request.body.entries : [];
  const json = options.body ? await readJson(request) : MISSING;
  for (const dependency of options.dependencies ?? []) await dependency(request);

  const rawPath: Record<string, string> = {};
  route.names.forEach((name, index) => {
    rawPath[name] = match[index + 1];
  });
  const issues: ValidationIssue[] = [];
  const path = {
    ...rawPath,
    ...validateParams(options.path, "path", (name) => (name in rawPath ? [rawPath[name]] : []), issues),
  };
  const query = validateParams(options.query, "query", (name) => request.query.getAll(name), issues);
  const headers = validateParams(
    options.headers,
    "header",
    (name) => (request.headers.has(name) ? [request.headers.get(name)] : []),
    issues,
    (name) => name.replaceAll("_", "-"),
  );
  const form: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(options.form ?? {})) {
    const received = formValues(formEntries, name, schema.isSequence);
    const value = received.length === 0 ? MISSING : schema.isSequence ? received : received[0];
    form[name] = validateParam(schema, value, ["body", name], issues);
  }
  const body = options.body ? plainNumbers(validateParam(options.body, json, ["body"], issues)) : undefined;
  if (issues.length > 0) throw new RequestValidationError(issues);

  const result = await (route.handler as Handler<unknown>)({ request, path, query, headers, form, body });
  if (result instanceof HttpResponse) return result;
  let data = result;
  if (options.response) {
    const checked = options.response.safeParse(result, ["response"]);
    if (checked.issues !== null) throw new ValidationError("response", checked.issues);
    data = checked.value;
  }
  return jsonResponse(data, { status: options.status });
}

/** Find and call the route for a request. Throws `HTTPException` or `RequestValidationError`. */
export async function dispatch(routes: readonly Route[], request: EngineRequest): Promise<HttpResponse> {
  let allowed: string | null = null;
  for (const route of routes) {
    const match = route.pattern.exec(request.path);
    if (match === null) continue;
    if (route.method === request.method) return callRoute(route, match, request);
    // As in Starlette, the first route with this path decides which methods are allowed.
    allowed ??= route.method;
  }
  if (allowed !== null) throw new HTTPException(405, "Method Not Allowed", { Allow: allowed });
  throw new HTTPException(501, `Lumina-Web does not support ${request.method} ${request.path}`);
}
