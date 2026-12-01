// SPDX-License-Identifier: AGPL-3.0-only
// Reference: tools/oracle/gen_engine.py (FastAPI and Starlette). Level E: statuses, bodies and headers must match.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contentDisposition, fileToResponse } from "../src/api/file_response";
import { type EngineRequest, HTTPException, type RequestBody } from "../src/engine/http";
import { APIRouter, RequestValidationError, dispatch } from "../src/engine/router";
import * as t from "../src/engine/schema";

function loadCases<T>(name: string): T[] {
  const url = new URL(`../../tests/fixtures/engine/${name}.json`, import.meta.url);
  return (JSON.parse(readFileSync(url, "utf8")) as { cases: T[] }).cases;
}

const Point = t.model("Point", { x: t.int(), y: t.int().default(0) });
const router = new APIRouter();

router.post("/form", {
  form: {
    file: t.file(),
    second: t.file().nullable().default(null),
    title: t.str().default("untitled"),
    required: t.str(),
    count: t.int().ge(1).default(3),
    ratio: t.float().ge(0).finite().default(0.1),
    flag: t.bool().default(false),
    names: t.list(t.str()).nullable().default(null),
    mixed: t.union<[string[], string]>(t.list(t.str()), t.str()).nullable().default(null),
  },
  query: { scale: t.int().ge(1).default(1) },
}, async ({ form: { file, second, ...form }, query }) => ({
  file: [file.name, await file.text()], second: second?.name ?? null, ...form, scale: query.scale,
}));

router.post("/body/{item_id}", {
  path: { item_id: t.int() },
  body: Point,
  query: { q: t.str().maxLength(3).nullable().default(null), tags: t.list(t.str()).default(() => []) },
  headers: {
    x_token: t.str().nullable().default(null),
    "X-Lumina-Project-Context": t.str().nullable().default(null),
  },
  response: Point,
}, ({ path, body, query, headers }) => ({
  x: body.x + path.item_id,
  y: query.tags.length + (query.q ?? "").length + (headers.x_token ?? "").length +
    (headers["X-Lumina-Project-Context"] ?? "").length,
  removed: true,
}));

router.get("/items/{name}", {}, ({ path }) => ({ item: path.name }));
router.get("/items/{path:path}/all", {}, ({ path }) => ({ path: path.path }));
router.delete("/items/{name}", {}, ({ path }) => ({ deleted: path.name }));

interface HttpCase {
  request: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    fields?: [string, string][];
    files?: Record<string, [string, string]>;
    json?: unknown;
    content?: string;
  };
  status: number;
  allow: string | null;
  body: unknown;
}

function createRequest(item: HttpCase["request"]): EngineRequest {
  const url = new URL(item.url, "http://localhost");
  const headers = new Headers(item.headers);
  let body: RequestBody = null;
  if (item.fields) {
    const files = Object.entries(item.files ?? {})
      .map(([name, [filename, text]]): [string, File] => [name, new File([text], filename)]);
    body = { kind: "form", entries: [...item.fields, ...files] };
  } else if (item.json !== undefined) {
    headers.set("content-type", "application/json");
    body = { kind: "text", text: JSON.stringify(item.json) };
  } else if (item.content !== undefined) {
    body = { kind: "blob", blob: new Blob([item.content]) };
  }
  return {
    method: item.method, path: decodeURIComponent(url.pathname), query: url.searchParams, headers, body,
    signal: new AbortController().signal,
  };
}

async function send(request: EngineRequest): Promise<{ status: number; allow: string | null; body: unknown }> {
  try {
    const response = await dispatch(router.routes, request);
    return { status: response.status, allow: null, body: JSON.parse(response.body as string) as unknown };
  } catch (error) {
    if (error instanceof HTTPException) {
      return { status: error.status_code, allow: error.headers?.Allow ?? null, body: { detail: error.detail } };
    }
    if (error instanceof RequestValidationError) return { status: 422, allow: null, body: { detail: error.issues } };
    throw error;
  }
}

describe("router", () => {
  it.each(loadCases<HttpCase>("http").map((item) => [JSON.stringify(item.request), item] as const))(
    "matches FastAPI: %s",
    async (_name, item) => {
      const actual = await send(createRequest(item.request));
      // HTTP has no body in a HEAD response.
      const body = item.request.method === "HEAD" ? null : actual.body;
      expect({ ...actual, body }).toEqual({ status: item.status, allow: item.allow, body: item.body });
    },
  );

  it("reports an unsupported API clearly", async () => {
    const actual = await send(createRequest({ method: "GET", url: "/api/unknown" }));
    expect(actual).toMatchObject({ status: 501, body: { detail: "Lumina-Web does not support GET /api/unknown" } });
  });

  it("reports invalid JSON like FastAPI", async () => {
    const actual = await send(createRequest({
      method: "POST", url: "/body/1", content: "{", headers: { "content-type": "application/json" },
    }));
    expect(actual).toMatchObject({ status: 422, body: { detail: [{ type: "json_invalid", msg: "JSON decode error" }] } });
  });

  it("includes routers with a prefix and runs dependencies first", async () => {
    const child = new APIRouter("/child");
    child.get("/{id}", {
      query: { required: t.int() },
      dependencies: [() => {
        throw new HTTPException(403, "denied");
      }],
    }, () => null);
    const parent = new APIRouter("/api");
    parent.include(child);
    const request = createRequest({ method: "GET", url: "/api/child/1" });
    await expect(dispatch(parent.routes, request)).rejects.toMatchObject({ status_code: 403, detail: "denied" });
  });
});

interface RangeCase {
  filename: string;
  range: string | null;
  status: number;
  headers: Record<string, string>;
  body: string;
}

describe("file responses", () => {
  const file = new File(["0123456789".repeat(2)], "data.bin", { lastModified: 1_700_000_000_000 });

  it.each(loadCases<RangeCase>("ranges").map((item) => [`${item.filename} ${item.range?.slice(0, 40)}`, item] as const))(
    "matches Starlette: %s",
    async (_name, item) => {
      const response = fileToResponse(file, "x/data.bin", item.filename, new Headers(item.range ? { range: item.range } : {}));
      let body = await new Blob(response.body === null ? [] : [response.body]).text();
      const headers: Record<string, string> = {};
      for (const name of Object.keys(item.headers)) {
        // The browser sets the length of text errors. The reference uses a test media type.
        if (name === "content-length" && item.status >= 400) continue;
        headers[name] = (response.headers.get(name) ?? "").replace("application/octet-stream", "model/test");
      }
      const boundary = headers["content-type"]?.split("boundary=")[1];
      if (boundary) {
        body = body.replaceAll(boundary, "BOUNDARY").replaceAll("application/octet-stream", "model/test");
        headers["content-type"] = headers["content-type"].replace(boundary, "BOUNDARY");
        // The test media type is shorter, and it appears once in each part.
        delete headers["content-length"];
      }
      const expected = { ...item.headers };
      if (item.status >= 400 || boundary) delete expected["content-length"];
      expect({ status: response.status, headers, body }).toEqual({ status: item.status, headers: expected, body: item.body });
      if (boundary) expect(response.headers.get("content-length")).toBe(String((response.body as Blob).size));
    },
  );

  it("uses If-Range only when the file is unchanged", () => {
    const request = (ifRange: string) =>
      fileToResponse(file, "x/a.glb", "a.glb", new Headers({ range: "bytes=0-1", "if-range": ifRange }));
    const full = request("other");
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("model/gltf-binary");
    expect(request(full.headers.get("etag")!).status).toBe(206);
    expect(request(full.headers.get("last-modified")!).status).toBe(206);
  });

  it("quotes file names like Python", () => {
    expect(contentDisposition("a/b_-.~.3mf")).toBe('attachment; filename="a/b_-.~.3mf"');
    expect(contentDisposition("é (1).3mf")).toBe("attachment; filename*=utf-8''%C3%A9%20%281%29.3mf");
  });
});
