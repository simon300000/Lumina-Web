// SPDX-License-Identifier: AGPL-3.0-only
// Part of Lumina-Web, a port of Lumina-Layers (Lumina Studio)
// https://github.com/lumina-layer-studio/Lumina-Layers

/**
 * The parts of `neroued_3mf` 0.4.2 used by Lumina. Meshes are copied once into the memory of
 * this module and stay there until `dispose()`. WASM memory does not shrink, so run large
 * exports in a Worker that can be replaced.
 */
import {
  IndexError, MemoryError, OSError, RuntimeError, ValueError, isMemoryError, registerError,
} from "../engine/errors.ts";
import { CallArgs, allocate } from "./call.ts";
import { type EmscriptenModule, loadWasm } from "./loader";

interface N3mfModule extends EmscriptenModule {
  n3SinkWrite: (pointer: number, size: number) => boolean;
  _n3_create(): number;
  _n3_destroy(builder: number): void;
  _n3_call(builder: number, fn: number, data: number, size: number, result: number): number;
  _n3_detect_watermark(data: number, size: number): number;
  _n3_output(index: number): number;
  _n3_output_size(index: number): number;
}

/** `neroued_3mf.InputError`. */
export class InputError extends ValueError {}
registerError("neroued_3mf.InputError", InputError);

/** `neroued_3mf.IOError`. */
export class N3mfIOError extends OSError {}
registerError("neroued_3mf.IOError", N3mfIOError);

// The order must match kFunctions in native/wasm/n3mf/binding.cpp.
const FUNCTIONS = [
  "set_language",
  "add_namespace",
  "add_metadata",
  "add_external_model_metadata",
  "add_base_material_group",
  "add_mesh_object",
  "add_component_object",
  "set_part_number",
  "add_object_metadata",
  "set_object_uuid",
  "set_component_uuid",
  "set_component_transform",
  "enable_production",
  "set_production_merge_objects",
  "set_production_build_uuid",
  "set_production_assembly_uuid",
  "add_production_group",
  "add_build_item",
  "add_custom_part",
  "add_custom_relationship",
  "add_custom_content_type",
  "plan_production_layout",
  "write",
] as const;
type FunctionName = (typeof FUNCTIONS)[number];

const [VALUE, ERROR_KIND, ERROR_MESSAGE] = [0, 1, 2];
const ERRORS = { InputError, IOError: N3mfIOError, MemoryError, ValueError, IndexError, RuntimeError };

/** 3x3 rotation in row-major order, then the translation. Stored as float32. */
export type Transform = readonly number[];
export const IDENTITY: Transform = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
export const translation = (x: number, y: number, z: number): Transform => [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z];

export interface BaseMaterial {
  name: string;
  /** RGB or RGBA, 0-255. */
  color: readonly number[];
}

export interface WriteOptions {
  compactXml?: boolean;
  /** Significant digits, 1-9. */
  vertexPrecision?: number;
  filterDegenerate?: boolean;
  /** L1 watermark payload. Empty means no L1 watermark; the L2 marker is always written. */
  watermark?: Uint8Array;
}

/** Receives the archive in order. It must use the bytes before returning, and may throw to stop. */
export type Sink = (chunk: Uint8Array<ArrayBuffer>) => void;

function outputBytes(module: N3mfModule, index: number): Uint8Array {
  const start = module._n3_output(index) >>> 0;
  return module.HEAPU8.slice(start, start + (module._n3_output_size(index) >>> 0));
}

function nativeError(module: N3mfModule): Error {
  const kind = new TextDecoder().decode(outputBytes(module, ERROR_KIND)) as keyof typeof ERRORS;
  return new ERRORS[kind](new TextDecoder().decode(outputBytes(module, ERROR_MESSAGE)));
}

/** `neroued_3mf.DocumentBuilder` together with `build()` and `write_to_file()`. */
export class DocumentBuilder {
  private builder: number;
  private readonly meshes: number[] = [];

  constructor(private readonly module: N3mfModule) {
    this.builder = module._n3_create() >>> 0;
    if (this.builder === 0) throw new MemoryError("std::bad_alloc");
  }

  private call(name: FunctionName, args: CallArgs): number {
    if (this.builder === 0) throw new RuntimeError("the 3MF builder was already disposed");
    const { module } = this;
    const data = args.finish();
    // Four bytes for the result, then the arguments.
    const pointer = module._malloc(data.length + 4) >>> 0;
    if (pointer === 0) throw new MemoryError("std::bad_alloc");
    module.HEAPU8.set(data, pointer + 4);
    let status: number;
    try {
      status = module._n3_call(this.builder, FUNCTIONS.indexOf(name), pointer + 4, data.length, pointer);
    } catch (error) {
      // The module aborted and must not be used again.
      this.builder = 0;
      loading = null;
      throw isMemoryError(error) ? new MemoryError(String(error)) : error;
    }
    const result = new DataView(module.HEAPU8.buffer).getUint32(pointer, true);
    module._free(pointer);
    if (status !== 0) throw nativeError(module);
    return result;
  }

  private copyArray(array: Float32Array | Uint32Array): number {
    const pointer = allocate(this.module, new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    if (pointer === 0) throw new MemoryError(`Unable to allocate ${array.byteLength} bytes for a 3MF mesh`);
    this.meshes.push(pointer);
    return pointer;
  }

  setLanguage(language: string): void {
    this.call("set_language", new CallArgs().str(language));
  }

  addNamespace(prefix: string, uri: string): void {
    this.call("add_namespace", new CallArgs().str(prefix).str(uri));
  }

  addMetadata(name: string, value: string): void {
    this.call("add_metadata", new CallArgs().str(name).str(value));
  }

  addExternalModelMetadata(name: string, value: string): void {
    this.call("add_external_model_metadata", new CallArgs().str(name).str(value));
  }

  addBaseMaterialGroup(materials: readonly BaseMaterial[]): number {
    const args = new CallArgs().u32(materials.length);
    for (const { name, color } of materials) {
      const channels = [color[0], color[1], color[2], color[3] ?? 255];
      if (!channels.every((channel) => Number.isInteger(channel) && channel! >= 0 && channel! <= 255)) {
        throw new InputError(`invalid material color: ${color.join(", ")}`);
      }
      args.str(name).u32(channels.reduce<number>((value, channel) => value * 256 + channel!, 0));
    }
    return this.call("add_base_material_group", args);
  }

  /**
   * Copy a mesh into the module. `triangleProperties` holds `pid, p1, p2, p3` for each triangle.
   * The arrays can be released after this call.
   */
  addMeshObject(
    name: string, vertices: Float32Array, triangles: Uint32Array,
    options: { pid?: number | null; pindex?: number | null; triangleProperties?: Uint32Array | null } = {},
  ): number {
    const properties = options.triangleProperties ?? new Uint32Array(0);
    if (vertices.length % 3 !== 0 || triangles.length % 3 !== 0 || properties.length % 4 !== 0) {
      throw new InputError("mesh arrays have an invalid shape");
    }
    const args = new CallArgs().str(name)
      .u32(this.copyArray(vertices)).u32(vertices.length / 3)
      .u32(this.copyArray(triangles)).u32(triangles.length / 3)
      .u32(properties.length === 0 ? 0 : this.copyArray(properties)).u32(properties.length / 4);
    for (const value of [options.pid, options.pindex]) {
      args.flag(value != null);
      if (value != null) args.u32(value);
    }
    return this.call("add_mesh_object", args);
  }

  addComponentObject(
    name: string, components: readonly { objectId: number; transform: Transform }[],
  ): number {
    const args = new CallArgs().str(name).u32(components.length);
    for (const { objectId, transform } of components) putTransform(args.u32(objectId), transform);
    return this.call("add_component_object", args);
  }

  setPartNumber(objectId: number, partNumber: string): void {
    this.call("set_part_number", new CallArgs().u32(objectId).str(partNumber));
  }

  addObjectMetadata(objectId: number, name: string, value: string, type = ""): void {
    this.call("add_object_metadata", new CallArgs().u32(objectId).str(name).str(value).str(type));
  }

  setObjectUuid(objectId: number, uuid: string): void {
    this.call("set_object_uuid", new CallArgs().u32(objectId).str(uuid));
  }

  setComponentUuid(objectId: number, uuid: string): void {
    this.call("set_component_uuid", new CallArgs().u32(objectId).str(uuid));
  }

  setComponentTransform(objectId: number, transform: Transform): void {
    this.call("set_component_transform", putTransform(new CallArgs().u32(objectId), transform));
  }

  enableProduction(transform: Transform = IDENTITY): void {
    this.call("enable_production", putTransform(new CallArgs(), transform));
  }

  setProductionMergeObjects(merge: boolean): void {
    this.call("set_production_merge_objects", new CallArgs().flag(merge));
  }

  setProductionBuildUuid(uuid: string): void {
    this.call("set_production_build_uuid", new CallArgs().str(uuid));
  }

  setProductionAssemblyUuid(uuid: string): void {
    this.call("set_production_assembly_uuid", new CallArgs().str(uuid));
  }

  addProductionGroup(name: string, objectIds: readonly number[], uuid = ""): number {
    const args = new CallArgs().str(name).u32(objectIds.length);
    for (const id of objectIds) args.u32(id);
    return this.call("add_production_group", args.str(uuid));
  }

  addBuildItem(
    objectId: number,
    options: { transform?: Transform; uuid?: string; attributes?: Record<string, string> } = {},
  ): void {
    const args = putTransform(new CallArgs().u32(objectId), options.transform ?? IDENTITY).str(options.uuid ?? "");
    const attributes = Object.entries(options.attributes ?? {});
    args.u32(attributes.length);
    for (const [key, value] of attributes) args.str(key).str(value);
    this.call("add_build_item", args);
  }

  addCustomPart(path: string, contentType: string, data: Uint8Array): void {
    this.call("add_custom_part", new CallArgs().str(path).str(contentType).data(data));
  }

  addCustomRelationship(source: string, id: string, type: string, target: string): void {
    this.call("add_custom_relationship", new CallArgs().str(source).str(id).str(type).str(target));
  }

  addCustomContentType(extension: string, contentType: string): void {
    this.call("add_custom_content_type", new CallArgs().str(extension).str(contentType));
  }

  planProductionLayout(): { assemblyId: number; externalObjectIds: number[] } {
    this.call("plan_production_layout", new CallArgs());
    const bytes = outputBytes(this.module, VALUE);
    const [assemblyId, ...externalObjectIds] = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    return { assemblyId: assemblyId!, externalObjectIds };
  }

  /**
   * Build the document and write the complete archive. If the sink throws, writing stops and
   * the same error is thrown here; nothing else is sent to the sink. Call this only once.
   */
  write(sink: Sink, options: WriteOptions = {}): void {
    const { module } = this;
    let failure: { error: unknown } | null = null;
    module.n3SinkWrite = (pointer, size) => {
      if (failure) return false;
      try {
        sink(module.HEAPU8.subarray(pointer, pointer + size));
        return true;
      } catch (error) {
        failure = { error };
        return false;
      }
    };
    try {
      this.call("write", new CallArgs().flag(options.compactXml ?? false).u32(options.vertexPrecision ?? 9)
        .flag(options.filterDegenerate ?? false).data(options.watermark ?? new Uint8Array(0)));
    } catch (error) {
      throw failure ? (failure as { error: unknown }).error : error;
    } finally {
      module.n3SinkWrite = () => false;
    }
  }

  /** Release the document and its meshes. Always call this, also after an error. */
  dispose(): void {
    if (this.builder === 0) return;
    this.module._n3_destroy(this.builder);
    this.builder = 0;
    for (const pointer of this.meshes) this.module._free(pointer);
    this.meshes.length = 0;
  }
}

function putTransform(args: CallArgs, transform: Transform): CallArgs {
  if (transform.length !== 12) throw new InputError("a 3MF transform needs 12 values");
  for (const value of transform) args.f32(value);
  return args;
}

let loading: Promise<N3mfModule> | null = null;

function loadModule(): Promise<N3mfModule> {
  // After an abort, the next export needs a new instance.
  loading ??= loadWasm<N3mfModule>("n3mf", { fresh: true }).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

/** `DocumentBuilder()` with the millimeter unit that Lumina always uses. */
export async function createDocumentBuilder(): Promise<DocumentBuilder> {
  return new DocumentBuilder(await loadModule());
}

/** Size of the writer's memory, for measurements. */
export async function n3mfMemoryBytes(): Promise<number> {
  return (await loadModule()).HEAPU8.buffer.byteLength;
}

/** For tests: the decoded L1 payload and whether the L2 marker exists. */
export async function detectWatermark(file: Uint8Array): Promise<{ payload: Uint8Array; hasL2: boolean }> {
  const module = await loadModule();
  const pointer = allocate(module, file);
  if (pointer === 0) throw new MemoryError("std::bad_alloc");
  try {
    if (module._n3_detect_watermark(pointer, file.length) !== 0) throw nativeError(module);
    const value = outputBytes(module, VALUE);
    return { payload: value.subarray(1), hasL2: value[0] === 1 };
  } finally {
    module._free(pointer);
  }
}
