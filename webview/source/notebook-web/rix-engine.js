import { outputAnchor } from "./document-references.js";
import { registerNotebookCel } from "./cel-embedding.js";
import { createNotebookAuthoringService, diagnosticForRixError } from "./authoring.js";
export { diagnosticForRixError } from "./authoring.js";
import { createOutputBundleHost } from "../../../../rix/src/runtime/output-bundle-host.js";
import { renderMarkdown } from "../../../../rix/plugins/renderers/document-renderers.js";
import { Integer, Rational, RationalInterval } from "@ratmath/core";
import {
  Context,
  createDefaultRegistry,
  createDefaultSystemContext,
  createGraphicsTextPlan,
  evaluate,
  evaluateAsync,
  evaluateObserved,
  evaluateObservedAsync,
  formatValue,
  isOutputValue,
  lower,
  parse,
  parseAndEvaluate,
  posToLineCol,
  renderOutputHtml,
  tokenize,
} from "../../../../rix/src/index.js";
import { createEvaluationBudget, evaluationCheckpoint, EvaluationLimitError } from "../../../../rix/src/runtime/evaluation-budget.js";
import { disposeAsyncResources, drainBackgroundTasks } from "../../../../rix/src/runtime/async-runtime.js";
import { withFinalizerActivationAsync, withFinalizerActivationSync } from "../../../../rix/src/runtime/finalization.js";
import { clonePluginCatalog } from "../plugin-catalog-core.js";
import { gridLatex } from "../output-latex.js";
import { assertNotebookEngine } from "../../../docshell/src/contracts.js";

/** Parse portable fence directives; this is intentionally independent of UI. */
export function parseFenceMetadata(header = "") {
  const metadata = { raw: header.trim(), flags: new Set(), execution: "flow", role: "out", showCode: false, showOutput: true, unknown: [] };
  for (const token of header.trim().split(/\s+/).filter(Boolean)) {
    const normalized = token.toLowerCase();
    if (["flow", "singleton", "refresh"].includes(normalized)) {
      metadata.flags.add(normalized);
      metadata.execution = normalized;
    } else if (["expensive", "whiteboard"].includes(normalized)) metadata.flags.add(normalized);
    else if (normalized === "set") Object.assign(metadata, { role: "set", showCode: false, showOutput: false });
    else if (normalized === "edu") Object.assign(metadata, { role: "edu", showCode: true, showOutput: true });
    else if (normalized === "out") Object.assign(metadata, { role: "out", showCode: false, showOutput: true });
    else metadata.unknown.push(token);
  }
  return metadata;
}

// CommonMark-style fenced blocks: a fence opens with three or more backticks
// or tildes (indented at most three spaces) and closes with a line of the same
// character at least as long. Fences nested inside a longer fence are content.
function scanFences(source) {
  const fences = []; let open = null; let offset = 0;
  for (const line of source.split("\n")) {
    const lineEnd = offset + line.length;
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!open && marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      open = { start: offset, codeStart: Math.min(lineEnd + 1, source.length), char: marker[1][0], length: marker[1].length, info: marker[2].trim(), line: source.slice(0, offset).split("\n").length };
    } else if (open && marker && marker[1][0] === open.char && marker[1].length >= open.length && !marker[2].trim()) {
      fences.push({ ...open, codeEnd: offset, end: lineEnd }); open = null;
    }
    offset = lineEnd + 1;
  }
  if (open) fences.push({ ...open, codeEnd: source.length, end: source.length, unclosed: true });
  return fences;
}

export function extractRixCells(source) {
  const cells = [];
  for (const fence of scanFences(source)) {
    const info = fence.info.match(/^rix(?:[ \t]+(.*))?$/i);
    if (fence.char !== "`" || fence.unclosed || !info) continue;
    cells.push({ index: cells.length, start: fence.start, end: fence.end, codeStart: fence.codeStart, code: source.slice(fence.codeStart, fence.codeEnd), codeLine: fence.line + 1, line: fence.line, metadata: parseFenceMetadata(info[1] || "") });
  }
  return cells;
}

export function isInRixCell(source, position) {
  return extractRixCells(source).some((cell) => position >= cell.codeStart && position <= cell.codeStart + cell.code.length);
}

export function whiteboardSourceNamespace(source, cell) {
  const existing = cell?.code?.match(/\b(geometryboardcell\d+)(?:seed|graph)\b/i)?.[1];
  if (existing) return existing.toLowerCase();
  let largest = 0;
  for (const match of String(source).matchAll(/\bgeometryboardcell(\d+)(?:seed|graph)\b/gi)) {
    largest = Math.max(largest, Number(match[1]));
  }
  return `geometryboardcell${largest + 1}`;
}


export function extractInlineExpressions(source) {
  const expressions = [];
  const fences = scanFences(source);
  let fenceIndex = 0;
  for (let index = 0; index < source.length;) {
    const fence = fences[fenceIndex];
    if (fence && index >= fence.start) { index = Math.max(index, fence.end); fenceIndex += 1; continue; }
    if (source[index] === "`") {
      // An inline code span ends at the next backtick run of the same length.
      const run = source.slice(index).match(/^`+/)[0].length;
      const limit = fence ? fence.start : source.length;
      let close = -1;
      for (let probe = source.indexOf("`", index + run); probe !== -1 && probe < limit; probe = source.indexOf("`", probe + 1)) {
        const length = source.slice(probe).match(/^`+/)[0].length;
        if (length === run) { close = probe; break; }
        probe += length - 1;
      }
      index = close === -1 ? index + run : close + run;
      continue;
    }
    if (source[index] !== "@" || source[index + 1] !== "{") { index += 1; continue; }
    let depth = 1; let quote = null; let escaped = false; let cursor = index + 2;
    for (; cursor < source.length && depth > 0; cursor += 1) {
      const character = source[cursor];
      if (quote) { if (escaped) escaped = false; else if (character === "\\") escaped = true; else if (character === quote) quote = null; continue; }
      if (character === '"' || character === "'") quote = character;
      else if (character === "{") depth += 1;
      else if (character === "}") depth -= 1;
    }
    if (depth !== 0) { index += 2; continue; }
    const expression = source.slice(index + 2, cursor - 1).trim();
    if (expression) expressions.push({ start: index, end: cursor, expression, codeStart: index + 2 + source.slice(index + 2, cursor - 1).search(/\S/), line: source.slice(0, index).split("\n").length });
    index = cursor;
  }
  return expressions;
}

export function parseNotebookDocument(source) {
  const cells = extractRixCells(source);
  const inlines = extractInlineExpressions(source);
  const nodes = [...cells.map((value) => ({ type: "cell", start: value.start, end: value.end, value })), ...inlines.map((value) => ({ type: "inline", start: value.start, end: value.end, value }))].sort((left, right) => left.start - right.start);
  const content = [];
  let cursor = 0;
  for (const node of nodes) {
    if (node.start > cursor) content.push({ type: "markdown", start: cursor, end: node.start, source: source.slice(cursor, node.start) });
    content.push(node); cursor = node.end;
  }
  if (cursor < source.length) content.push({ type: "markdown", start: cursor, end: source.length, source: source.slice(cursor) });
  return { source, cells, inlines, nodes, content };
}

function splitTopLevelStatements(source) {
  const statements = []; let start = null; let depth = 0;
  const openers = new Set(["(", "[", "{", "{!", "{=", "{?", "{;", "{|", "{:", "{..", "{@", "{#", "{$", "{^", "{>"]);
  for (const token of tokenize(source)) {
    if (token.type === "End") break;
    // A comment between statements lowers to its own NOP node; keep it as its own entry so sources stay aligned.
    if (start === null && token.kind === "comment") { statements.push({ start: token.pos[0], code: source.slice(token.pos[0], token.pos[2]).trim(), comment: true }); continue; }
    // A string token's content position skips its opening quote, so a statement that begins with a string starts at the token itself.
    if (start === null) start = token.type === "String" ? token.pos[0] + source.slice(token.pos[0]).search(/\S/) : token.pos[1] ?? token.pos[0];
    if (openers.has(token.value)) depth += 1;
    if ([")", "]", "}"].includes(token.value)) depth = Math.max(0, depth - 1);
    if (token.value === ";" && depth === 0) { statements.push({ start, code: source.slice(start, token.pos[2]).trim() }); start = null; }
  }
  if (start !== null) statements.push({ start, code: source.slice(start).trim() });
  return statements.filter((statement) => statement.comment || statement.code.length > 0);
}

function asRational(value, name) {
  if (value instanceof Rational) return value;
  if (value instanceof Integer) return new Rational(value);
  throw new Error(`${name} must be an exact RiX number`);
}
function asInterval(value) { if (value instanceof RationalInterval) return value; throw new Error("Slider interval must be a RiX interval such as 1:5"); }
function asPositiveCount(value, name) {
  if (!(value instanceof Integer) || value.value <= 0n) throw new Error(`${name} must be a positive integer`);
  const count = Number(value.value);
  if (!Number.isSafeInteger(count) || count > 10_000) throw new Error(`${name} must be at most 10000`);
  return count;
}
function inferSliderConfig(args) {
  let interval = new RationalInterval(-10, 10); let start = null; let step = null; let steps = null;
  if (args.length === 1 && args[0]?.type === "map") {
    const entries = args[0].entries;
    interval = entries.has("interval") ? asInterval(entries.get("interval")) : interval;
    start = entries.has("start") ? asRational(entries.get("start"), "Slider start") : null;
    if (entries.has("step") && entries.has("steps")) throw new Error("Slider accepts either step or steps, not both");
    if (entries.has("step")) step = asRational(entries.get("step"), "Slider step");
    if (entries.has("steps")) steps = asPositiveCount(entries.get("steps"), "Slider steps");
  } else {
    if (args.length > 3) throw new Error("Slider accepts interval, step-or-steps, and start");
    if (args[0] !== undefined) interval = asInterval(args[0]);
    if (args[1] !== undefined) { const second = asRational(args[1], "Slider step-or-steps"); if (second.numerator === 0n) throw new Error("Slider step-or-steps cannot be zero"); if (second.denominator === 1n && second.numerator >= 3n) steps = asPositiveCount(new Integer(second.numerator), "Slider steps"); else step = second; }
    if (args[2] !== undefined) start = asRational(args[2], "Slider start");
  }
  const low = interval.low; const high = interval.high; const span = high.subtract(low);
  if (span.numerator === 0n) throw new Error("Slider interval endpoints must differ");
  if (step) { if (step.numerator < 0n) step = step.negate(); const proposed = Math.floor(span.toNumber() / step.toNumber()); if (!Number.isFinite(proposed) || proposed < 1) throw new Error("Slider step must fit inside its interval"); steps = Math.min(proposed, 10_000); }
  else { steps ??= 20; step = span.divide(new Integer(BigInt(steps))); }
  start ??= low.add(high).divide(new Integer(2));
  return { low, high, step, steps, startIndex: Math.max(0, Math.min(steps, Math.round((start.toNumber() - low.toNumber()) / step.toNumber()))) };
}

function createNotebookSlider(args, runtime) {
  const config = inferSliderConfig(args); const id = `${runtime.currentSourceId}:${runtime.sliderCounter++}`;
  const index = Math.max(0, Math.min(config.steps, runtime.sliderOverrides.get(id) ?? config.startIndex));
  const value = config.low.add(config.step.multiply(new Integer(BigInt(index)))); let valueWidth = 1;
  for (let sample = 0; sample <= Math.min(config.steps, 200); sample += 1) {
    const candidate = Math.round((config.steps * sample) / Math.min(config.steps, 200));
    valueWidth = Math.max(valueWidth, formatValue(config.low.add(config.step.multiply(new Integer(BigInt(candidate))))).length);
  }
  runtime.sliders.push({ ...config, id, index, value, valueWidth }); return value;
}

function makeNotebookRuntime(engine, overrides, options) {
  const registry = createDefaultRegistry();
  const runtime = { registry, context: new Context(), sliderCounter: 0, sliderOverrides: overrides, sliders: [], currentSourceId: "document", mode: options.mode === "static" ? "static" : "live", currentPublication: null };
  runtime.contexts = new Set([runtime.context]);
  runtime.context.setEnv("__async_resource_contexts__", runtime.contexts);
  options.captureRuntime?.(runtime);
  runtime.controller = options.controller || new AbortController();
  // Async runs budget each cell and inline expression separately (see
  // startEventBudget), so a limit in one cell keeps earlier results.
  runtime.limits = { maxSteps: options.maxSteps ?? 50_000_000, maxTimeMs: options.maxTimeMs ?? 30_000 };
  runtime.budget = options.async ? createEvaluationBudget({ ...runtime.limits, signal: runtime.controller.signal }) : null;
  runtime.taskWorkerPool = options.taskWorkerPool || engine.taskWorkerPool || null;
  runtime.cleanupGraceMs = options.cleanupGraceMs ?? 250;
  const pluginCatalog = clonePluginCatalog(options.pluginCatalog || engine.pluginCatalog);
  const systemContext = createDefaultSystemContext({ frozen: false, pluginCatalog });
  registerNotebookCel(systemContext, runtime, engine, options);
  systemContext.registerHost("slider", { impl(args) { return createNotebookSlider(args, runtime); }, doc: "Notebook-only interactive slider control" });
  for (const mode of ["static", "live"]) systemContext.registerHost(mode, {
    lazy: true,
    impl(args, context, run, execution) {
      if (args.length > 1) throw new Error(`.${mode} accepts at most one block`);
      if (args.length !== 1 || runtime.mode !== mode) return null;
      if (execution?.promiseAware) return context.withSharedBodyAsync(args[0], async () => { await run(args[0]); return null; });
      context.withSharedBody(args[0], () => run(args[0])); return null;
    }, doc: `Evaluate a notebook block only in ${mode} mode`,
  });
  for (const channel of ["out", "staticout", "liveout"]) systemContext.registerHost(channel === "staticout" ? "staticOut" : channel === "liveout" ? "liveOut" : "out", {
    lazy: true,
    impl(args, _context, run, execution) {
      if (args.length > 1) throw new Error(`.${channel} accepts zero or one argument`);
      if (!runtime.currentPublication) throw new Error(`.${channel} may only be used while running a notebook cell`);
      const target = channel === "out" ? "out" : channel === "staticout" ? "static" : "live";
      if (target !== "out" && target !== runtime.mode) return null;
      if (runtime.currentPublication[target].declared) throw new Error(`.${channel} may only be used once per cell`);
      const publication = runtime.currentPublication[target] = { declared: true, suppressed: args.length === 0, value: null };
      if (!args.length) return null;
      if (execution?.promiseAware) return Promise.resolve(run(args[0])).then((value) => { publication.value = value; return null; });
      publication.value = run(args[0]); return null;
    }, doc: "Choose the notebook publication output for this cell",
  });
  runtime.loadRixPlugin = ({ source, sourcePath, context, registry, systemContext: pluginSystemContext }) => parseAndEvaluate(source, { context, registry, systemContext: pluginSystemContext, file: sourcePath });
  for (const id of options.plugins || engine.plugins) pluginCatalog.load(id, { context: runtime.context, registry: runtime.registry, systemContext, loadRix: runtime.loadRixPlugin });
  systemContext.freeze(); runtime.systemContext = systemContext; return runtime;
}

function* executeCellSteps(cell, runtime, context) {
  runtime.currentSourceId = `cell:${cell.line}`;
  for (const [key, value] of Object.entries({ __system_context__: runtime.systemContext, __registry__: runtime.registry, __source__: cell.code, __current_file__: `<notebook cell at line ${cell.line}>`, __plugin_load_rix__: runtime.loadRixPlugin })) context.setEnv(key, value);
  const irNodes = lower(parse(cell.code)); const sources = splitTopLevelStatements(cell.code); const statements = []; let implicitOutput = { available: false, value: null };
  runtime.currentPublication = { out: { declared: false }, static: { declared: false }, live: { declared: false } };
  for (const [index, irNode] of irNodes.entries()) {
    if (irNode?.fn === "NOP") continue; // comments produce no result row or output
    const source = sources[index] || { start: irNode.pos?.[0] || 0, code: "<source unavailable>" }; const line = cell.codeLine + posToLineCol(cell.code, source.start).line - 1;
    try {
      const sliderStart = runtime.sliders.length;
      const hostCommand = irNode.fn === "SYS_CALL" && ["static", "live", "out", "staticout", "liveout"].includes(String(irNode.args?.[0] || ""));
      const publicationTarget = hostCommand
        ? String(irNode.args?.[0] || "").toLowerCase() === "out"
          ? "out"
          : String(irNode.args?.[0] || "").toLowerCase() === "staticout"
            ? "static"
            : String(irNode.args?.[0] || "").toLowerCase() === "liveout"
              ? "live"
              : null
        : null;
      const observed = yield { irNode, context, observed: true, options: publicationTarget ? {
        selectValue: (value) => runtime.currentPublication[publicationTarget]?.declared
          ? runtime.currentPublication[publicationTarget].value
          : value,
      } : {} };
      const value = observed.value;
      const sliderName = source.code.match(/^\s*([a-z][a-zA-Z0-9_]*)\s*:=\s*\.slider\s*\(/)?.[1] || "slider";
      for (const slider of runtime.sliders.slice(sliderStart)) Object.assign(slider, { name: sliderName, line });
      if (publicationTarget && runtime.currentPublication[publicationTarget]?.declared) runtime.currentPublication[publicationTarget].observed = observed;
      if (!hostCommand) implicitOutput = { available: true, value, observed };
      statements.push({ line, code: source.code, value, observed, content: formatValue(value), html: isOutputValue(value) ? renderOutputHtml(value, formatValue) : null, kind: "result", position: cell.codeStart + source.start });
    } catch (error) { if (runtime.controller.signal.aborted && error?.code !== "EVALUATION_LIMIT") throw error; statements.push({ line, code: source.code, content: error instanceof Error ? error.message : String(error), kind: "error", diagnostic: diagnosticForRixError(error, cell), position: cell.codeStart + source.start }); break; }
  }
  const channel = runtime.mode === "static" ? "static" : "live";
  const selected = runtime.currentPublication[channel].declared ? runtime.currentPublication[channel] : runtime.currentPublication.out.declared ? runtime.currentPublication.out : implicitOutput;
  const failure = statements.find(({ kind }) => kind === "error");
  // A static export must not present a failed cell's earlier value as its result.
  const publication = failure && runtime.mode === "static"
    ? { value: null, observed: null, content: failure.content, kind: "error" }
    : selected.available === false || selected.suppressed ? null : { value: selected.value, observed: selected.observed || null, content: formatValue(selected.value), kind: "result" };
  runtime.currentPublication = null; return { cell, statements, metadata: cell.metadata, staticOutput: runtime.mode === "static" ? publication : null, liveOutput: runtime.mode === "live" ? publication : null };
}

function* executeInlineSteps(inline, runtime) {
  const context = runtime.context; runtime.currentSourceId = `inline:${inline.line}`;
  for (const [key, value] of Object.entries({ __system_context__: runtime.systemContext, __registry__: runtime.registry, __source__: inline.expression, __current_file__: `<inline RiX expression at line ${inline.line}>`, __plugin_load_rix__: runtime.loadRixPlugin })) context.setEnv(key, value);
  const irNodes = lower(parse(inline.expression)); if (!irNodes.length) throw new Error("Inline RiX expression is empty"); let value; const sliderStart = runtime.sliders.length;
  for (const irNode of irNodes) value = yield { irNode, context };
  for (const slider of runtime.sliders.slice(sliderStart)) Object.assign(slider, { name: "Slider", line: inline.line });
  const content = formatValue(value); return { start: inline.start, end: inline.end, replacement: content, statement: { line: inline.line, code: `@{${inline.expression}}`, content, kind: "result", label: "Inline RiX", position: inline.start } };
}

function prepareContext(runtime, context) {
  runtime.contexts.add(context);
  context.setEnv("__evaluation_budget__", runtime.budget);
  context.setEnv("__async_resource_contexts__", runtime.contexts);
  if (runtime.taskWorkerPool) context.setEnv("__async_task_worker_pool__", runtime.taskWorkerPool);
  return context;
}
function cellContext(cell, runtime) {
  return prepareContext(runtime, cell.metadata.execution === "singleton" ? new Context() : cell.metadata.execution === "refresh" ? (runtime.context = new Context()) : runtime.context);
}
function driveSync(steps, runtime) {
  let step = steps.next();
  while (!step.done) {
    const { irNode, context, observed, options } = step.value;
    try { const value = (observed ? evaluateObserved : evaluate)(irNode, context, runtime.registry, runtime.systemContext, options); step = steps.next(value); }
    catch (error) { step = steps.throw(error); }
  }
  return step.value;
}
async function driveAsync(steps, runtime) {
  let step = steps.next();
  while (!step.done) {
    const { irNode, context, observed, options } = step.value;
    try { const value = await (observed ? evaluateObservedAsync : evaluateAsync)(irNode, context, runtime.registry, runtime.systemContext, options); evaluationCheckpoint(context); step = steps.next(value); }
    catch (error) { step = steps.throw(error); }
  }
  return step.value;
}
function executeCell(cell, runtime) {
  const context = cellContext(cell, runtime);
  return withFinalizerActivationSync(context, () => driveSync(executeCellSteps(cell, runtime, context), runtime));
}
function executeInlineExpression(inline, runtime) {
  const context = prepareContext(runtime, runtime.context);
  return withFinalizerActivationSync(context, () => driveSync(executeInlineSteps(inline, runtime), runtime));
}
async function executeEventAsync(event, runtime) {
  const context = event.type === "cell" ? cellContext(event.value, runtime) : prepareContext(runtime, runtime.context);
  return withFinalizerActivationAsync(context, () => driveAsync(event.type === "cell" ? executeCellSteps(event.value, runtime, context) : executeInlineSteps(event.value, runtime), runtime), { graceMs: runtime.cleanupGraceMs });
}
// A fresh step/time budget for one cell or inline expression. Its signal
// follows the run's controller, and the time limit aborts only this event.
function startEventBudget(runtime) {
  const controller = new AbortController();
  const follow = () => controller.abort(runtime.controller.signal.reason);
  if (runtime.controller.signal.aborted) follow();
  else runtime.controller.signal.addEventListener("abort", follow, { once: true });
  runtime.budget = createEvaluationBudget({ ...runtime.limits, signal: controller.signal });
  const timer = setTimeout(() => controller.abort(new EvaluationLimitError("Notebook evaluation time limit exceeded")), runtime.limits.maxTimeMs);
  return () => { clearTimeout(timer); runtime.controller.signal.removeEventListener("abort", follow); };
}
function cancellation(message = "Notebook run superseded") { return new DOMException(message, "AbortError"); }
async function settleWithin(promise, graceMs) {
  let timer;
  try { return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve([new Error(`Notebook cleanup exceeded ${graceMs}ms grace`)]), graceMs); })]); }
  finally { clearTimeout(timer); }
}

function replaceInlineExpressions(source, runs) { let cursor = 0; let rendered = ""; for (const run of runs) { rendered += source.slice(cursor, run.start) + run.replacement; cursor = run.end; } return rendered + source.slice(cursor); }

function escapeMarkdownCell(value) { return String(value).replaceAll("|", "\\|").replaceAll("\n", "<br>"); }
function graphicTextMarkdown(value) {
  const plan = createGraphicsTextPlan(value, formatValue);
  const details = [
    `> **Graphic description:** ${plan.summary}`,
    ...plan.relations.map((relation) => `> - ${relation.summary}`),
    ...plan.objects.slice(0, 25).map((object) => `> - ${object.id}: ${object.description}`),
  ];
  if (plan.objects.length > 25) details.push(`> - ${plan.objects.length - 25} additional retained objects`);
  return details.join("\n");
}
export function staticOutputMarkdown(value, { graphicReference = null, figureAlt = null } = {}) {
  if (!isOutputValue(value)) return formatValue(value);
  if (["image", "audio", "video", "asset"].includes(value.kind)) return renderMarkdown(value, { format: formatValue }).content;
  if (value.kind === "text") return formatValue(value.value);
  if (value.kind === "paragraph") return renderMarkdown(value, { format: formatValue }).content.trimEnd();
  if (value.kind === "heading") return renderMarkdown(value, { format: formatValue }).content.trimEnd();
  if (value.kind === "fragment") return value.children.map((child) => staticOutputMarkdown(child, { graphicReference })).join("\n\n");
  if (value.kind === "table") { const headings = value.columns.map((column) => escapeMarkdownCell(column.label)); const rows = value.rows.map((row) => `| ${row.map((cell) => escapeMarkdownCell(formatValue(cell))).join(" | ")} |`); return [outputAnchor(value.label), [`| ${headings.join(" | ")} |`, `| ${headings.map(() => "---").join(" | ")} |`, ...rows].join("\n"), value.caption ? `*${value.caption}*` : ""].filter(Boolean).join("\n\n"); }
  if (value.kind === "grid") return gridLatex(value, formatValue);
  if (value.kind === "graphic") {
    const description = graphicTextMarkdown(value);
    return graphicReference
      ? `![${figureAlt || createGraphicsTextPlan(value, formatValue).summary}](${graphicReference(value)})\n\n${description}`
      : description;
  }
  if (value.kind === "figure") return [outputAnchor(value.label), staticOutputMarkdown(value.content, { graphicReference, figureAlt: value.alt || value.caption || figureAlt }), value.caption ? `*${value.caption}*` : ""].filter(Boolean).join("\n\n");
  if (value.kind === "slide") return ["---", value.title ? `## ${value.title}` : "", staticOutputMarkdown(value.content, { graphicReference }), value.notes ? `<!-- Speaker notes: ${value.notes} -->` : ""].filter(Boolean).join("\n\n");
  if (value.kind === "slides") return value.slides.map((slide) => staticOutputMarkdown(slide, { graphicReference })).join("\n\n");
  return renderMarkdown(value, { format: formatValue, graphic: (graphic) => staticOutputMarkdown(graphic, { graphicReference }) }).content.trimEnd();
}
function staticCellReplacement(run, graphicReference) { if (run?.metadata.role === "set" || !run?.staticOutput) return ""; if (run.staticOutput.kind === "error") return `> **RiX export error:** ${run.staticOutput.content}`; return staticOutputMarkdown(run.staticOutput.value, { graphicReference }); }
export function renderStaticDocument(document, runs, inlineRuns, options = {}) {
  const inlineByStart = new Map(inlineRuns.map((run) => [run.start, run]));
  return document.content.map((node) => { if (node.type === "markdown") return node.source; if (node.type === "inline") return inlineByStart.get(node.start)?.replacement || ""; if (options.liveCellIndexes?.has(node.value.index) && options.liveCellPlaceholder) { const initial = staticCellReplacement(runs[node.value.index], options.graphicReference || null); return `\n\n<div class="rix-initial-cell" data-rix-initial-cell="${node.value.index}">\n\n${initial}\n\n</div>\n\n<!-- rix-live-cell:${node.value.index} -->\n\n`; } const replacement = staticCellReplacement(runs[node.value.index], options.graphicReference || null); return replacement ? `\n\n${replacement}\n\n` : ""; }).join("");
}

// The RatMath Shelf (@ratmath/rix-bridge) on demand: a document that never
// names `.shelf` or the `ratmath-shelf` plugin fetches none of it. One that does
// imports the bridge, fetches only the libraries it names, and runs with the
// plugin loaded.
const SHELF_SOURCE = /\.shelf\b|ratmath-shelf/;
let shelfBridge = null;
export function mentionsShelf(source) { return SHELF_SOURCE.test(String(source ?? "")); }
async function prepareNotebookShelf(engine, source) {
  if (!engine.pluginCatalog || !mentionsShelf(source)) return false;
  shelfBridge ??= import("@ratmath/rix-bridge/browser");
  const { prepareShelf } = await shelfBridge;
  await prepareShelf(engine.pluginCatalog, source);
  return /\.shelf\b/.test(source);
}

export function createRixNotebookEngine(configuration = {}) {
  const ownedRuns = new Set();
  let current = null;
  let closed = false;
  let generation = 0;
  const engine = {
    ...createOutputBundleHost({ assetStore: configuration.assetStore, authorizeExternal: configuration.authorizeExternal, format: formatValue }),
    pluginCatalog: configuration.pluginCatalog,
    plugins: configuration.plugins || [],
    taskWorkerPool: configuration.taskWorkerPool || null,
    readCelDocument: configuration.readCelDocument || null,
    configure(next = {}) { if (next.pluginCatalog) this.pluginCatalog = next.pluginCatalog; if (next.plugins) this.plugins = next.plugins; if (Object.hasOwn(next, 'readCelDocument')) this.readCelDocument = next.readCelDocument; authoring.invalidate(); return this; },
    parseDocument: parseNotebookDocument,
    validate(source) { return authoring.validate(source); },
    complete(source, position, explicit) { return authoring.complete(source, position, explicit); },
    hover(source, position) { return authoring.hover(source, position); },
    definitions(source, position) { return authoring.definitions(source, position); },
    getCompletions() { const context = createDefaultSystemContext({ pluginCatalog: this.pluginCatalog }); return context.getAllNames().map((name) => ({ label: name, type: "function", detail: `.${name}`, info: context.get(name)?.doc || "RiX system capability" })); },
    async executeDocumentAsync(source, options = {}) {
      if (closed) throw new Error("Notebook engine is closed");
      const token = options.isolated ? generation : ++generation;
      if (!options.isolated && current) { ownedRuns.delete(current); await disposeNotebookRun(current); }
      if (!options.isolated && token !== generation) throw cancellation();
      const controller = new AbortController();
      const abort = () => controller.abort(options.signal.reason || cancellation("Notebook run cancelled"));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      const document = parseNotebookDocument(source);
      const shelfPlugins = await prepareNotebookShelf(this, source) ? [...new Set([...(options.plugins || this.plugins), "ratmath-shelf"])] : options.plugins;
      let runtime;
      try { controller.signal.throwIfAborted(); runtime = makeNotebookRuntime(this, options.sliderOverrides || new Map(), { ...options, plugins: shelfPlugins, controller, async: true, captureRuntime: (value) => { runtime = value; } }); }
      catch (error) { options.signal?.removeEventListener("abort", abort); if (runtime) await disposeNotebookRun({ runtime }); throw error; }
      const run = { document, cells: document.cells, inlineRuns: [], runs: new Array(document.cells.length), outputStatements: [], sliders: runtime.sliders, runtime };
      ownedRuns.add(run); run.release = () => ownedRuns.delete(run);
      if (!options.isolated) current = run;
      const budgets = new Set();
      try {
        for (const event of document.nodes) {
          const endBudget = startEventBudget(runtime); budgets.add(endBudget);
          prepareContext(runtime, runtime.context);
          let result;
          try { result = await executeEventAsync(event, runtime); }
          catch (error) {
            // Cancellation ends the run; a step or time limit is this event's error.
            if (controller.signal.aborted && error?.code !== "EVALUATION_LIMIT") throw error;
            const content = error instanceof Error ? error.message : String(error);
            result = event.type === "cell"
              ? { cell: event.value, metadata: event.value.metadata, staticOutput: options.mode === "static" ? { value: null, content, kind: "error" } : null, statements: [{ line: event.value.codeLine, code: event.value.code.trim(), content, kind: "error", diagnostic: diagnosticForRixError(error, event.value), position: event.value.codeStart }] }
              : { start: event.start, end: event.end, replacement: `RiX error: ${content}`, statement: { line: event.value.line, code: `@{${event.value.expression}}`, content, kind: "error", label: "Inline RiX", diagnostic: diagnosticForRixError(error, event.value), position: event.start } };
          }
          finally { endBudget(); budgets.delete(endBudget); }
          controller.signal.throwIfAborted();
          if (event.type === "cell") {
            run.runs[event.value.index] = result;
            for (const statement of result.statements) statement.cell = event.value;
            run.outputStatements.push(...result.statements);
          } else { run.inlineRuns.push(result); run.outputStatements.push(result.statement); }
        }
        run.outputStatements.sort((left, right) => left.position - right.position);
        run.renderedSource = replaceInlineExpressions(source, run.inlineRuns);
        run.staticRenderedSource = options.mode === "static" ? renderStaticDocument(document, run.runs, run.inlineRuns) : null;
        return run;
      } catch (error) { await disposeNotebookRun(run); ownedRuns.delete(run); throw error; }
      finally { for (const endBudget of budgets) endBudget(); options.signal?.removeEventListener("abort", abort); for (const context of runtime.contexts) if (context.getEnv("__evaluation_budget__", null) === runtime.budget) context.env.delete("__evaluation_budget__"); }
    },
    async reset() {
      generation++; const runs = [...ownedRuns]; ownedRuns.clear(); current = null;
      return (await Promise.all(runs.map((run) => disposeNotebookRun(run)))).flat();
    },
    async dispose() { closed = true; const failures = await this.reset(); if (configuration.ownsTaskWorkerPool) await this.taskWorkerPool?.dispose(); return failures; },
    executeDocument(source, options = {}) {
      if (closed) throw new Error("Notebook engine is closed");
      const document = parseNotebookDocument(source); const runtime = makeNotebookRuntime(this, options.sliderOverrides || new Map(), options); const runs = new Array(document.cells.length); const inlineRuns = []; const outputStatements = [];
      for (const event of document.nodes) if (event.type === "cell") { const cell = event.value; try { runs[cell.index] = executeCell(cell, runtime); } catch (error) { runs[cell.index] = { cell, metadata: cell.metadata, staticOutput: options.mode === "static" ? { value: null, content: error instanceof Error ? error.message : String(error), kind: "error" } : null, statements: [{ line: cell.codeLine, code: cell.code.trim(), content: error instanceof Error ? error.message : String(error), kind: "error", diagnostic: diagnosticForRixError(error, cell), position: cell.codeStart }] }; } for (const statement of runs[cell.index].statements) statement.cell = cell; outputStatements.push(...runs[cell.index].statements); } else { try { const run = executeInlineExpression(event.value, runtime); inlineRuns.push(run); outputStatements.push(run.statement); } catch (error) { const content = error instanceof Error ? error.message : String(error); const run = { start: event.value.start, end: event.value.end, replacement: `RiX error: ${content}`, statement: { line: event.value.line, code: `@{${event.value.expression}}`, content, kind: "error", label: "Inline RiX", diagnostic: diagnosticForRixError(error, event.value), position: event.value.start } }; inlineRuns.push(run); outputStatements.push(run.statement); } }
      const run = { document, cells: document.cells, inlineRuns, runs, outputStatements: outputStatements.sort((left, right) => left.position - right.position), sliders: runtime.sliders, runtime, renderedSource: replaceInlineExpressions(source, inlineRuns), staticRenderedSource: options.mode === "static" ? renderStaticDocument(document, runs, inlineRuns) : null };
      ownedRuns.add(run); run.release = () => ownedRuns.delete(run); return run;
    },
  };
  const authoring = createNotebookAuthoringService({ parseDocument: parseNotebookDocument, getCatalog() {
    const context = createDefaultSystemContext({ pluginCatalog: engine.pluginCatalog });
    registerNotebookCel(context, {}, engine, {});
    return { entries: context.getAllNames().map((name) => ({ name, kind: "function", source: "rix-system", documentation: context.get(name)?.doc || "RiX system capability" })), plugins: engine.pluginCatalog?.list() || [] };
  } });
  return assertNotebookEngine(engine);
}

export function disposeNotebookRun(run) {
  if (!run) return Promise.resolve([]);
  run.release?.();
  if (run.runtime?.disposal) return run.runtime.disposal;
  if (run.runtime?.contexts) run.runtime.contexts.closed = true;
  clearTimeout(run.runtime?.timer);
  run.runtime?.controller?.abort(cancellation("Notebook run disposed"));
  const observed = new Set();
  for (const statement of run?.outputStatements || []) if (statement.observed) observed.add(statement.observed);
  for (const cellRun of run?.runs || []) {
    if (cellRun?.liveOutput?.observed) observed.add(cellRun.liveOutput.observed);
    if (cellRun?.staticOutput?.observed) observed.add(cellRun.staticOutput.observed);
  }
  for (const result of observed) result.dispose?.();
  const runtime = run.runtime;
  const cleanup = Promise.all([...(runtime?.contexts || [])].map(async (context) => {
    const failures = await disposeAsyncResources(context, { kind: "notebook disposed" });
    return [...failures, ...await drainBackgroundTasks(context)];
  })).then((results) => results.flat());
  run.disposal = settleWithin(cleanup, runtime?.cleanupGraceMs ?? 250);
  if (runtime) runtime.disposal = run.disposal;
  return run.disposal;
}
