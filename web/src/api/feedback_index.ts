// SPDX-License-Identifier: AGPL-3.0-only
// Ported from Lumina-Layers (Lumina Studio) api/feedback_index.py @ e31d78c8
// https://github.com/lumina-layer-studio/Lumina-Layers

// Differences: if the ticket contains a web engine log instead of Python logs, `index.md` says so. The list of
// attachments that were too large to upload is not ported, because the site does not upload feedback.
import { pyBool, pyGet, pyRepr, pyStr, pyStrip } from "../lib/py_builtins";
import { PyFloat } from "../lib/python_json";
import { type PyDict, errorMessage, errorName, isDict } from "./feedback_python";
import { getLogger } from "./structured_logging";

const log = getLogger("api.feedback_index");

const MISSING = "(missing)";
const RECENT_ACTIONS_LIMIT = 10;
const RECENT_API_ERRORS_LIMIT = 5;

const ADVANCED_PARAMS_FALLBACK_MD = "## Advanced Generation Parameters\n\n_(not captured)_\n";
const ADVANCED_PARAMS_FALLBACK_SUMMARY = "高级参数：(未采集)";

/** A value for a Markdown table cell. */
function safeStr(value: unknown): string {
  if (value === null || value === undefined) return MISSING;
  const text = pyStr(value);
  return text === "" ? MISSING : text.replaceAll("|", "\\|");
}

/** `value or fallback`. */
function or<T>(value: unknown, fallback: T): unknown {
  return pyBool(value) ? value : fallback;
}

function replyContact(payload: PyDict): [needsReply: boolean, contact: string | null] {
  const value = or(payload.user_contact, payload.user_email);
  const contact = typeof value === "string" ? pyStrip(value) : "";
  const needsReply = pyGet(payload, "needs_reply", contact !== "") === true;
  return [needsReply, needsReply && contact ? contact : null];
}

/** Escape Markdown and HTML, so that the contact is shown as plain text. */
function contactMarkdown(value: unknown): string {
  if (typeof value !== "string" || value === "") return MISSING;
  return value.replace(/([\\`*_{}[\]<>!&~|])/g, "\\$1");
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Milliseconds since the epoch as HH:MM:SS (UTC). */
function formatTimestampMs(value: unknown): string {
  if (typeof value === "boolean") return "00:00:00";
  if (typeof value !== "number" && typeof value !== "bigint" && !(value instanceof PyFloat)) return MISSING;
  const milliseconds = Number(value);
  // Python can format the years 1 to 9999. It rounds to microseconds first.
  if (!(milliseconds >= -62135596800000 && milliseconds < 253402300800000)) return MISSING;
  return new Date(Math.floor(Math.round(milliseconds * 1000) / 1000)).toISOString().slice(11, 19);
}

function collectApiErrors(actionHistory: unknown): PyDict[] {
  return asList(actionHistory).filter((entry): entry is PyDict =>
    isDict(entry) && entry.action_type === "api_error");
}

function formatActionsTable(actionHistory: unknown): string {
  const rows = asList(actionHistory).slice(-RECENT_ACTIONS_LIMIT);
  if (rows.length === 0) return "_(no actions recorded)_\n";
  const lines = ["| time | action | changed | snapshot |", "|---|---|---|---|"];
  for (const entry of rows) {
    if (!isDict(entry)) continue;
    const changed = isDict(entry.changed_fields)
      ? Object.entries(entry.changed_fields)
        .filter((item): item is [string, PyDict] => isDict(item[1]))
        .map(([name, delta]) => `${name}: ${pyRepr(delta.from)}→${pyRepr(delta.to)}`)
        .join(", ")
      : "";
    const { snapshot } = entry;
    const details = isDict(snapshot)
      ? ["source_version", "color_mode", "lut_name", "active_tab"]
        .filter((key) => pyBool(snapshot[key]))
        .map((key) => `${key}=${pyStr(snapshot[key])}`)
        .join(" / ")
      : "";
    lines.push(
      `| ${formatTimestampMs(entry.timestamp)} | ${safeStr(entry.action_type)} | ` +
        `${safeStr(changed)} | ${safeStr(details)} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatApiErrorsTable(actionHistory: unknown): string {
  const errors = collectApiErrors(actionHistory).slice(-RECENT_API_ERRORS_LIMIT);
  if (errors.length === 0) return "";
  const lines = [
    "",
    "## Recent API Errors (last 5)",
    "",
    "| time | status | request_id | path | message |",
    "|---|---|---|---|---|",
  ];
  for (const entry of errors) {
    const error = isDict(entry.error) ? entry.error : {};
    lines.push(
      `| ${formatTimestampMs(entry.timestamp)} | ${safeStr(error.status_code)} | ${safeStr(error.request_id)} | ` +
        `${safeStr(error.path)} | ${safeStr(error.error_message)} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatAttachmentsTable(attachments: unknown): string {
  if (!isDict(attachments) || !pyBool(attachments)) return "_(no attachments)_\n";
  const lines = ["| kind | status | filename | size (bytes) | detail |", "|---|---|---|---|---|"];
  const kinds = [
    "original_image", "final_artifact", "lut", "materials_bundle", "screenshot", "session_data", "backend_logs",
  ];
  for (const kind of kinds) {
    const entry = attachments[kind];
    if (!isDict(entry)) {
      lines.push(`| ${kind} | ${MISSING} | ${MISSING} | ${MISSING} | ${MISSING} |`);
      continue;
    }
    const size = or(entry.size_bytes, entry.compressed_size_bytes);
    const details: string[] = [];
    const add = (label: string, value: unknown) => {
      if (pyBool(value)) details.push(`${label}=${pyStr(value)}`);
    };
    if (kind === "original_image") {
      add("capture", entry.capture_source);
      add("direct", entry.direct_upload_status);
    }
    if (kind === "lut") {
      add("kind", entry.kind);
      add("preset", entry.preset_relative_path);
    }
    if (kind === "materials_bundle") {
      add("entries", entry.entry_count);
      add("dirs", asList(entry.included_dirs).length);
    }
    if (kind === "backend_logs" && isDict(entry) && entry.log_source === "web_engine") add("note", entry.description);
    if (pyBool(entry.error_type) || pyBool(entry.error_message)) {
      details.push(
        `error=${pyStr(or(entry.error_type, "AttachmentError"))}: ` +
          pyStr(or(entry.error_message, "Attachment failed")),
      );
    }
    lines.push(
      `| ${kind} | ${safeStr(entry.status)} | ${safeStr(entry.filename)} | ${safeStr(size)} | ` +
        `${details.length > 0 ? details.join(", ") : MISSING} |`,
    );
  }
  for (const entry of or(attachments.source_files, []) as unknown[]) {
    lines.push(
      `| source_file | ${safeStr(pyGet(entry, "status"))} | ${safeStr(pyGet(entry, "filename"))} | ` +
        `${safeStr(pyGet(entry, "size_bytes"))} | ${safeStr(pyGet(entry, "original_filename"))} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function reproductionSuggestion(ticketId: string, context: PyDict): string[] {
  const lines: string[] = [];
  const lastError = collectApiErrors(context.action_history).at(-1);
  if (lastError) {
    const error = isDict(lastError.error) ? lastError.error : {};
    const statusCode = error.status_code ?? null;
    if (pyBool(error.path) && statusCode !== null) {
      lines.push(
        `最后一次 API 错误在 \`${pyStr(error.path)}\` (${pyStr(statusCode)})，从此处开始调试。` +
          ` / Last API error at \`${pyStr(error.path)}\` (${pyStr(statusCode)}) — start debugging there.`,
      );
    }
  }
  if (context.source_version === "material" && context.material_dynamic_layer_count_enabled === true) {
    const minimum = pyStr(context.material_min_layer_count);
    const maximum = pyStr(context.material_max_layer_count);
    const tolerance = pyStr(context.material_delta_e00_tolerance);
    lines.push(
      "用户启用了耗材档案动态层数" +
        `（${minimum}-${maximum} 层，ΔE00 容差 ${tolerance}）；` +
        "复现时保持相同基板耗材和范围。" +
        " / Dynamic material layers were enabled " +
        `(${minimum}-${maximum}, ΔE00 tolerance ${tolerance}); preserve the ` +
        "backing material and range when reproducing.",
    );
  } else if (context.source_version === "material" && (context.material_layer_count ?? null) !== null) {
    const layers = pyStr(context.material_layer_count);
    lines.push(
      `用户使用耗材档案高保真模式（${layers} 层）；确认档案正确加载。` +
        ` / User was in material-archive high-fidelity mode (${layers} layers);` +
        " verify the material archive loaded correctly.",
    );
  }
  lines.push(
    `运行 \`python scripts/load_bug_repro.py ${ticketId}\` 可在本地重建 session。` +
      " / Run the command above to rebuild the session locally.",
  );
  return lines;
}

/** Feature switches in display order: the group and its switch. */
const INDEX_TOGGLE_GROUPS = [
  ["relief", "enable_relief"],
  ["outline", "enable_outline"],
  ["outline", "enable_inner_outline"],
  ["cloisonne", "enable_cloisonne"],
  ["coating", "enable_coating"],
  ["loop", "add_loop"],
  ["fridge_magnet", "enable_fridge_magnet"],
  ["puzzle", "puzzleEnabled"],
  ["large_format", "largeFormatEnabled"],
] as const;

function formatAdvancedParamsSection(context: PyDict): string {
  const params = context.advanced_params;
  if (!isDict(params) || !pyBool(params)) return ADVANCED_PARAMS_FALLBACK_MD;
  const lines = ["## Advanced Generation Parameters", ""];

  const dimensions = isDict(params.dimensions) ? params.dimensions : {};
  const dimension = (key: string) => pyGet(dimensions, key, MISSING);
  const backing = pyGet(dimensions, "base_spacer_thick", dimension("spacer_thick"));
  lines.push(
    `- Dimensions: ${safeStr(dimension("target_width_mm"))} × ${safeStr(dimension("target_height_mm"))} mm`,
    `- Backing: ${safeStr(backing)} mm / ${safeStr(dimension("backing_infill_density_percent"))}% infill`,
  );

  const generation = isDict(params.generation) ? params.generation : {};
  lines.push(
    `- structure_mode: ${safeStr(generation.structure_mode)}`,
    `- modeling_mode: ${safeStr(generation.modeling_mode)}`,
    `- svg_pixels_per_mm: ${safeStr(generation.svg_pixels_per_mm)}`,
    `- enable_wipe_tower_auto_placement: ${safeStr(pyGet(generation, "enable_wipe_tower_auto_placement", MISSING))}`,
  );
  for (const field of [
    "svg_hole_compensation_enabled", "svg_hole_max_area_mm2", "svg_hole_max_width_mm", "backing_output",
    "external_spool_material",
  ]) {
    if (Object.hasOwn(generation, field)) lines.push(`- ${field}: ${safeStr(generation[field])}`);
  }
  const warnings = asList(generation.wipe_tower_warning_codes);
  if (warnings.length > 0) lines.push(`- wipe_tower_warning_codes: ${warnings.slice(0, 8).map(safeStr).join(", ")}`);

  for (const [group, toggle] of INDEX_TOGGLE_GROUPS) {
    const values = params[group];
    const value = isDict(values) ? values[toggle] : undefined;
    lines.push(`- ${toggle}: ${value === true ? "enabled" : value === false ? "disabled" : MISSING}`);
  }

  const { coating, outline } = params;
  if (isDict(outline)) {
    for (const field of ["outline_width", "inner_outline_width"]) {
      lines.push(`- ${field}: ${safeStr(pyGet(outline, field, MISSING))}`);
    }
  }

  if (isDict(coating) && pyBool(coating.enable_coating)) {
    lines.push("- coating_material: automatic (source material type; mixed defaults to PLA)");
    const reference = coating.coating_material;
    if (isDict(reference)) {
      lines.push(`- legacy_coating_material: ${safeStr(reference.source)} / ${safeStr(reference.key)}`);
    }
  }

  const replacement = isDict(params.color_replacement) ? params.color_replacement : {};
  lines.push(`- spatial_edit_count: ${safeStr(pyGet(replacement, "spatial_edit_count", MISSING))}`);
  return `${lines.join("\n")}\n`;
}

/** If this part fails, the rest of the document is still written. */
function guarded(render: () => string, fallback: string, message: string, surface: string): string {
  try {
    return render();
  } catch (error) {
    log.warning(message, {
      event: "feedback_advanced_params_failed",
      error_type: errorName(error),
      error_message: errorMessage(error),
      surface,
    });
    return fallback;
  }
}

/** Feature switches in the summary: the group, its switch and the label. */
const SUMMARY_TOGGLE_CHECKS = [
  ["relief", "enable_relief", "浮雕"],
  ["outline", "enable_outline", "描边"],
  ["outline", "enable_inner_outline", "内轮廓"],
  ["cloisonne", "enable_cloisonne", "景泰蓝"],
  ["fridge_magnet", "enable_fridge_magnet", "冰箱贴"],
  ["puzzle", "puzzleEnabled", "拼图"],
  ["large_format", "largeFormatEnabled", "大幅面"],
] as const;

function formatAdvancedParamsSummaryLine(context: PyDict): string {
  const params = context.advanced_params;
  if (!isDict(params) || pyBool(params._size_trimmed)) return ADVANCED_PARAMS_FALLBACK_SUMMARY;
  const dimensions = isDict(params.dimensions) ? params.dimensions : {};
  const dimension = (key: string) => pyGet(dimensions, key, "?");
  const backing = pyGet(dimensions, "base_spacer_thick", dimension("spacer_thick"));
  const labels = SUMMARY_TOGGLE_CHECKS
    .filter(([group, toggle]) => {
      const values = params[group];
      return isDict(values) && values[toggle] === true;
    })
    .map(([, , label]) => label);
  return `尺寸 ${pyStr(dimension("target_width_mm"))}×${pyStr(dimension("target_height_mm"))} mm，` +
    `底板 ${pyStr(backing)} mm / ${pyStr(dimension("backing_infill_density_percent"))}% 填充，` +
    `已开启：${labels.length > 0 ? labels.join("、") : "无"}。`;
}

/** Only these Workshop fields are shown. */
function formatWorkshopSection(context: PyDict): string {
  const { workshop } = context;
  if (!isDict(workshop)) return "";
  return [
    "## Creative Workshop Diagnostics",
    "",
    `- module: ${safeStr(workshop.module_id)}@${safeStr(workshop.module_version)}`,
    `- install_source: ${safeStr(workshop.install_source)}`,
    `- audit_status: ${safeStr(workshop.audit_status)}`,
    `- runtime_mode: ${safeStr(workshop.runtime_mode)}`,
    `- error_code: ${safeStr(workshop.error_code)}`,
    "",
  ].join("\n");
}

function formatWorkshopSummary(context: PyDict): string {
  const { workshop } = context;
  if (!isDict(workshop)) return "";
  return `创意工坊：${safeStr(workshop.module_id)}@${safeStr(workshop.module_version)}，` +
    `来源 ${safeStr(workshop.install_source)}，` +
    `审核 ${safeStr(workshop.audit_status)}，` +
    `运行模式 ${safeStr(workshop.runtime_mode)}，` +
    `错误 ${safeStr(workshop.error_code)}。`;
}

/** `str.rstrip()` for the generated sections. */
function rstrip(text: string): string {
  const stripped = pyStrip(`x${text}`);
  return stripped.slice(1);
}

const SNAPSHOT_FIELDS = [
  "active_tab",
  "custom_3mf_template_id",
  "source_version",
  "color_mode",
  "lut_name",
  "selected_material_dir_names",
  "material_layer_count",
  "material_dynamic_layer_count_enabled",
  "material_min_layer_count",
  "material_max_layer_count",
  "material_delta_e00_tolerance",
  "material_layer_height_mm",
  "material_backing_material_dir_name",
  "preserve_upload_filename_for_3mf",
  "enable_wipe_tower_auto_placement",
  "enable_smooth_vector_preview",
  "vector_preview_renderer",
  "vector_preview_fallback_reason",
];

/** Render `index.md`. */
export function generateIndexMarkdown(ticketId: string, payload: PyDict): string {
  const context = or(payload.context, {}) as PyDict;
  const attachments = or(payload.attachments, {});
  const [needsReply, contact] = replyContact(payload);
  const snapshotLines = SNAPSHOT_FIELDS.map((key) => `- ${key}: ${safeStr(pyGet(context, key))}`);
  const sessionLines = asList(context.session_history).slice(0, 5).filter(isDict).map((entry) =>
    `- ${pyStr(pyGet(entry, "workstream", "unknown"))}: ` +
      `${pyStr(pyGet(entry, "session_id", "(missing)"))} ` +
      `(last_seen_at=${pyStr(pyGet(entry, "last_seen_at", "?"))})`);
  const workshop = formatWorkshopSection(context);
  const apiErrors = formatApiErrorsTable(context.action_history);
  const logs = isDict(attachments) ? attachments.backend_logs : undefined;
  const logFile = isDict(logs) && logs.log_source === "web_engine"
    ? "logs/0000_lumina-web-engine.log"
    : "logs/lumina_*.log";
  return [
    `# Bug Ticket ${ticketId}`,
    "",
    `Received (Beijing): ${safeStr(payload.received_at_cst)}  `,
    `User email: ${contactMarkdown(needsReply ? payload.user_email : null)}  `,
    `Needs reply: ${needsReply ? "Yes" : "No"}  `,
    `Contact: ${contactMarkdown(contact)}`,
    "",
    "## Description",
    "",
    safeStr(payload.description),
    "",
    "## Workflow Snapshot (at submit time)",
    "",
    ...snapshotLines,
    "",
    ...(workshop ? [rstrip(workshop), ""] : []),
    rstrip(guarded(
      () => formatAdvancedParamsSection(context), ADVANCED_PARAMS_FALLBACK_MD,
      "Advanced params index rendering failed.", "index_markdown",
    )),
    "",
    "## Recent Actions (last 10)",
    "",
    rstrip(formatActionsTable(context.action_history)),
    ...(apiErrors ? [rstrip(apiErrors)] : []),
    "",
    "## Attachments",
    "",
    rstrip(formatAttachmentsTable(attachments)),
    "",
    "## Reproduction Suggestion",
    "",
    reproductionSuggestion(ticketId, context).map((line, index) => `${index + 1}. ${line}`).join("\n"),
    "",
    "## Session IDs for backend log grep",
    "",
    sessionLines.length > 0 ? sessionLines.join("\n") : "_(no session history recorded)_",
    "",
    "grep recipe:",
    "",
    "```",
    `jq 'select(.session_id == "<paste here>")' ${logFile}`,
    "```",
    "",
  ].join("\n");
}

const onOff = (value: unknown): string => (value === true ? "开启" : value === false ? "关闭" : "(未采集)");

/** Render `summary.txt`, a short Chinese summary. */
export function generateSummaryText(ticketId: string, payload: PyDict): string {
  const context = or(payload.context, {}) as PyDict;
  const text = (key: string, fallback: string): string => pyStr(or(pyGet(context, key), fallback));
  const [needsReply, contact] = replyContact(payload);
  const replyDetails = `需要回复：${needsReply ? "是" : "否"}${contact ? `。联系方式：${contact}` : ""}`;
  const sourceVersion = text("source_version", "legacy");

  const smooth = context.enable_smooth_vector_preview;
  const preference = smooth === true ? "平滑" : smooth === false ? "兼容模式" : "(未采集)";
  const renderer = context.vector_preview_renderer ?? null;
  const rendererLabel = renderer === "vector_analytic" ? "平滑轮廓"
    : renderer === "segmented" ? "分段模型"
      : renderer === null ? "(未记录)" : "(未知)";
  let rendererLine = `矢量预览：${preference}；当前轻量模型：${rendererLabel}。`;
  if (pyBool(context.vector_preview_fallback_reason)) {
    rendererLine += ` 回退原因：${pyStr(context.vector_preview_fallback_reason)}。`;
  }

  const actionHistory = or(context.action_history, []);
  const actions = asList(actionHistory).slice(-5).filter(isDict)
    .map((entry) => `${formatTimestampMs(entry.timestamp)} ${pyStr(pyGet(entry, "action_type", "?"))}`);
  const errors = collectApiErrors(actionHistory).slice(-3).map((entry) => {
    const error = or(entry.error, {});
    return `${formatTimestampMs(entry.timestamp)} ${pyStr(pyGet(error, "path", "?"))} ` +
      `(${pyStr(pyGet(error, "status_code", "?"))})`;
  });

  const attachments = or(payload.attachments, {});
  const attachmentLines: string[] = [];
  for (const kind of [
    "original_image", "final_artifact", "lut", "materials_bundle", "session_data", "backend_logs",
  ]) {
    const entry = pyGet(attachments, kind);
    if (!isDict(entry)) continue;
    const detail = kind === "original_image"
      ? `（来源=${pyStr(or(entry.capture_source, "(无)"))}，直接上传=${pyStr(or(entry.direct_upload_status, "(未知)"))}）`
      : "";
    attachmentLines.push(
      `- ${kind}: ${pyStr(pyGet(entry, "status", "unknown"))} → ${pyStr(or(entry.filename, "(无)"))}${detail}`,
    );
  }
  for (const entry of or(pyGet(attachments, "source_files"), []) as unknown[]) {
    attachmentLines.push(
      `- source_file: ${pyStr(pyGet(entry, "status"))} → ${pyStr(pyGet(entry, "filename"))} ` +
        `（原名=${pyStr(pyGet(entry, "original_filename"))}）`,
    );
  }

  let materialBlock = "";
  if (sourceVersion === "material") {
    const selected = or(context.selected_material_dir_names, null) as string[] | null;
    const materials = selected === null ? "(未选择)" : selected.join(", ");
    const layerHeight = pyStr(context.material_layer_height_mm);
    const backing = text("material_backing_material_dir_name", "(无)");
    materialBlock = context.material_dynamic_layer_count_enabled === true
      ? `选中耗材：${materials}；动态层数：开启；` +
        `最小层数：${pyStr(context.material_min_layer_count)}；` +
        `最大层数：${pyStr(context.material_max_layer_count)}；` +
        `ΔE00 容差：${pyStr(context.material_delta_e00_tolerance)}；层高：${layerHeight}mm；底板：${backing}。`
      : `选中耗材：${materials}；` +
        `层数：${pyStr(context.material_layer_count)}；层高：${layerHeight}mm；底板：${backing}。`;
  }

  let advancedLine = guarded(
    () => formatAdvancedParamsSummaryLine(context), ADVANCED_PARAMS_FALLBACK_SUMMARY,
    "Advanced params summary rendering failed.", "summary_text",
  );
  if (pyBool(context.custom_3mf_template_id)) {
    advancedLine += ` 3MF template: ${safeStr(context.custom_3mf_template_id)}.`;
  }
  const workshopLine = formatWorkshopSummary(context);

  return `工单 ${ticketId} 于 ${pyStr(or(payload.received_at_cst, "(未知时间)"))} 受理。用户描述：\n` +
    `"${pyStr(or(payload.description, "(无描述)"))}"\n\n` +
    `${replyDetails}。\n\n` +
    `提交时工作流：${text("active_tab", "unknown")} Tab / ${sourceVersion} 模式 / ` +
    `颜色模式 ${text("color_mode", "(无)")} / LUT ${text("lut_name", "(无)")}。${materialBlock}\n\n` +
    `沿用上传文件名：${onOff(context.preserve_upload_filename_for_3mf)}。\n\n` +
    `擦料塔自动摆放：${onOff(context.enable_wipe_tower_auto_placement)}。\n\n` +
    `${rendererLine}\n\n` +
    (workshopLine ? `${workshopLine}\n\n` : "") +
    `${advancedLine}\n\n` +
    `最近操作：${actions.length > 0 ? actions.join(" → ") : "(无记录)"}。\n\n` +
    `最近 API 错误：${errors.length > 0 ? errors.join(" / ") : "(无)"}。\n\n` +
    `复现资源：\n${attachmentLines.length > 0 ? attachmentLines.join("\n") : "(无附件)"}` +
    `\n\n跑 \`python scripts/load_bug_repro.py ${ticketId}\` 可在本地重建 session。\n`;
}
