import { existsSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import {
  DynamicBorder,
  getLanguageFromPath,
  highlightCode,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { HumanRequest } from "#approve-chain/runtime/run-step-chain";
import type { HumanChoice, HumanPromptRequest, HumanPromptTarget, HumanUI } from "#approve-chain/nodes/human";
import { isEscalationRequest } from "#approve-chain/nodes/human/selection";
import { approvalText, resolveApprovalLanguage, type ApprovalText } from "./approval-i18n";
import { buildEditDiff, fallbackPreview, type DiffLine } from "./write-diff";

const CANCEL_OPTION = "Cancel - do not approve";
const APPROVE_OPTION = "Approve this call once";
const DENY_OPTION = "Deny this call";
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function serializeArguments(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== "string") return "{}";
    return text.length <= 400 ? text : text.slice(0, 397) + "...";
  } catch {
    return "{}";
  }
}

export interface HumanPromptFacts {
  /** True when the call is an unresolved escalation of a host-execution request. */
  readonly escalation: boolean;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly reason: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly targetPaths: readonly string[];
  readonly title: string;
  readonly options: readonly string[];
  readonly approveOption: string;
  readonly denyOption: string;
  readonly cancelOption: string;
}

/**
 * Facts the default human selector renders. An escalation request names the
 * reason, the tool and the final arguments in its title; a normal request never
 * claims to be an escalation.
 */
export function humanPromptFacts(request: HumanPromptRequest): HumanPromptFacts {
  const toolName = nonEmpty(request.call.toolName) ?? "tool";
  const escalation = isEscalationRequest(request);
  const tier = request.call.hostExecutionRequest?.elevation.tier;
  const reason = request.call.hostExecutionRequest?.reason.trim() ?? "";
  const reasonSuffix = reason.length === 0 ? "" : ` Reason: ${reason}`;
  const description = request.call.hostExecutionRequest?.toolDescription?.trim();
  const descriptionSuffix = description === undefined || description.length === 0 ? "" : ` Tool description: ${description}`;
  const originalArguments = request.call.hostExecutionRequest?.originalArguments;
  const originalSuffix = originalArguments === undefined ? "" : ` Original arguments: ${serializeArguments(originalArguments)}`;
  const args = serializeArguments(request.call.arguments);
  const text = approvalText[resolveApprovalLanguage()];
  const targetPaths = request.selectedFileTarget === undefined ? [] : formatHumanTargetPaths(request.selectedFileTarget, text);
  const shellTargetPaths = formatShellTargetPaths(request, text);
  const pathSuffix = [...targetPaths, ...shellTargetPaths].join("; ");
  const title = tier === "host"
    ? `Host execution request for ${toolName} (outside the OS sandbox).${descriptionSuffix}${reasonSuffix}${originalSuffix}${pathSuffix.length === 0 ? "" : ` ${pathSuffix}`} Final arguments: ${args}`
    : tier === "default"
      ? `Default sandbox elevation request for ${toolName}.${descriptionSuffix}${reasonSuffix}${originalSuffix}${pathSuffix.length === 0 ? "" : ` ${pathSuffix}`} Final arguments: ${args}`
      : escalation
        ? `Ordinary ${toolName} call cannot receive Host execution.${descriptionSuffix}${reasonSuffix}${originalSuffix} Arguments: ${args}`
        : `Approve ${toolName} call?${reasonSuffix} Arguments: ${args}`;
  return {
    escalation,
    toolName,
    toolCallId: request.call.toolCallId,
    reason,
    arguments: request.call.arguments,
    targetPaths,
    title,
    options: [CANCEL_OPTION, APPROVE_OPTION, DENY_OPTION],
    approveOption: APPROVE_OPTION,
    denyOption: DENY_OPTION,
    cancelOption: CANCEL_OPTION,
  };
}

function formatHumanTargetPaths(target: HumanPromptTarget, text: ApprovalText): readonly string[] {
  if (target.requestedPath === target.resolvedPath) return [`${text.path}  ${target.requestedPath}`];
  return [
    `${text.requestedPath}  ${target.requestedPath}`,
    `${text.resolvedPath}  ${target.resolvedPath}`,
  ];
}

function formatShellTargetPaths(request: HumanRequest, text: ApprovalText): readonly string[] {
  const review = request.call.shellAnalysis?.targets;
  if (review === undefined) return [];
  const lines = review.targets.flatMap((target) => {
    const effect = target.effect === "read" ? "read" : target.effect === "write" ? "write"
      : target.effect === "delete" ? "delete" : "unknown";
    const original = `${text.commandTarget} (${effect})  ${target.requestedPath}`;
    return target.actualPath === undefined || target.actualPath === target.requestedPath
      ? [original]
      : [original, `${text.resolvedPath}  ${target.actualPath}`];
  });
  if (review.unknown) lines.push(text.unknownCommandTargets);
  else if (lines.length === 0) lines.push(text.noCommandTargets);
  return lines;
}
function formatHumanArguments(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "[unserializable arguments]";
  } catch {
    return "[unserializable arguments]";
  }
}

function conciseArgs(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [String(value)];
  }
  const record = value as Record<string, unknown>;
  const lines: string[] = [];
  for (const [key, val] of Object.entries(record)) {
    if (typeof val === "string") {
      const parts = val.replace(/\r\n/g, "\n").split("\n");
      if (parts.length === 1) lines.push(`${key}: ${val}`);
      else lines.push(`${key}:`, ...parts.map((part) => `  ${part}`));
    } else if (typeof val === "number" || typeof val === "boolean") {
      lines.push(`${key}: ${val}`);
    } else if (val === null || val === undefined) {
      lines.push(`${key}: (none)`);
    } else {
      try {
        lines.push(`${key}: ${JSON.stringify(val)}`);
      } catch {
        lines.push(`${key}: [unserializable]`);
      }
    }
  }
  return lines.length > 0 ? lines : [formatHumanArguments(value)];
}

export function plainPreviewLines(value: unknown): DiffLine[] {
  return conciseArgs(value).map((text) => ({ kind: "plain" as const, text }));
}

function highlightedFileLines(content: string, filePath: string, text: ApprovalText): DiffLine[] {
  if (content === "") return [{ kind: "plain", text: text.emptyFile }];
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = fallbackPreview(normalized);
  const highlighted = highlightCode(normalized, getLanguageFromPath(filePath));
  return lines.map((line, index) => ({
    kind: "syntax" as const,
    lineNumber: line.lineNumber,
    text: highlighted[index] ?? line.text,
  }));
}

export function buildApprovalPreview(request: HumanRequest, cwd: string, text: ApprovalText): DiffLine[] {
  const toolName = request.call.toolName;
  const args = request.call.arguments as Record<string, unknown> | undefined;
  if (toolName === "write" && args !== undefined) {
    const path = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : "";
    return highlightedFileLines(content, isAbsolute(path) ? path : resolve(cwd, path), text);
  }
  if (toolName === "edit" && args !== undefined) {
    const edits = Array.isArray(args.edits) ? (args.edits as unknown[]) : undefined;
    if (edits !== undefined && edits.length > 0) {
      const lines: DiffLine[] = [];
      for (const entry of edits) {
        if (typeof entry !== "object" || entry === null) continue;
        const record = entry as Record<string, unknown>;
        const oldText = typeof record.oldText === "string" ? record.oldText : "";
        const newText = typeof record.newText === "string" ? record.newText : "";
        lines.push(...buildEditDiff(oldText, newText));
      }
      if (lines.length > 0) return lines;
    }
    const oldText = typeof args.oldText === "string" ? args.oldText : "";
    const newText = typeof args.newText === "string" ? args.newText : "";
    if (oldText !== "" || newText !== "") return buildEditDiff(oldText, newText);
  }
  // read / powershell / bash / others: show concise name + args, no JSON, no diff color.
  return plainPreviewLines(request.call.arguments);
}

export function renderHumanTitle(request: HumanPromptRequest, cwd: string, highlight: (value: string) => string, text: ApprovalText): string {
  const escalation = isEscalationRequest(request);
  const reason = escalation ? request.call.hostExecutionRequest?.reason.trim() ?? "" : "";
  const args = request.call.arguments as Record<string, unknown> | undefined;
  const path = args !== undefined && typeof args.path === "string" ? args.path : "";
  const fileTool = request.call.toolName === "write" || request.call.toolName === "edit";
  const absolutePath = request.selectedFileTarget?.resolvedPath ?? (path === "" ? "" : isAbsolute(path) ? path : resolve(cwd, path));
  const targetPaths = request.selectedFileTarget === undefined
    ? []
    : formatHumanTargetPaths(request.selectedFileTarget, text);
  const shellTargetPaths = formatShellTargetPaths(request, text);
  const elevation = request.call.hostExecutionRequest?.elevation;
  const tier = elevation?.tier;
  const requestTitle = text.request(request.call.toolName, tier === undefined ? undefined : highlight(text.elevation(tier)));
  const description = request.call.hostExecutionRequest?.toolDescription?.trim() ?? "";
  const hostBoundary = tier === "host" ? text.hostBoundary : "";
  const ordinaryHostNotice = escalation && elevation === undefined ? text.ordinaryHostUnavailable : "";
  let operation = "";
  if (request.call.toolName === "write") {
    operation = absolutePath !== "" && existsSync(absolutePath) ? text.overwriteFile : text.createFile;
  } else if (request.call.toolName === "edit") {
    operation = text.editFile;
  }
  return [
    requestTitle,
    hostBoundary,
    ordinaryHostNotice,
    description.length === 0 ? "" : `${text.description}  ${description}`,
    fileTool ? `${text.operation}  ${operation} · ${path === "" ? "" : basename(path)}` : "",
    ...targetPaths,
    ...shellTargetPaths,
    targetPaths.length === 0 && path !== ""
        ? `${text.path}  ${absolutePath}`
        : "",
    request.call.hostExecutionRequest?.originalArguments === undefined
      ? ""
      : `${text.originalArguments}  ${serializeArguments(request.call.hostExecutionRequest.originalArguments)}`,
    reason.length > 0 ? `${text.reason}  ${reason}` : "",
  ].filter((part) => part.length > 0).join("\n");
}

export function approvalPreviewTitle(request: HumanRequest, text: ApprovalText): string {
  if (request.call.toolName === "write") return text.fileContent;
  if (request.call.toolName === "edit") return text.edits;
  return text.arguments;
}

class ApprovalPreviewRule extends Container {
  constructor(private readonly theme: Theme) {
    super();
  }

  override render(width: number): string[] {
    return [this.theme.fg("muted", "┄".repeat(Math.max(1, width)))];
  }
}

export class HumanApprovalSelectorComponent extends Container {
  private selectedIndex = -1;
  private readonly listContainer = new Container();

  constructor(
    titleLines: readonly string[],
    previewLines: readonly DiffLine[],
    previewTitle: string,
    private readonly options: readonly string[],
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    private readonly onSelect: (option: string) => void,
    private readonly onCancel: () => void,
    argumentLines: readonly DiffLine[] = [],
    text: ApprovalText = approvalText.en,
  ) {
    super();
    this.addChild(new DynamicBorder());
    const [heading, ...details] = titleLines;
    if (heading !== undefined) this.addChild(new Text(this.theme.fg("accent", this.theme.bold("◆  " + heading)), 0, 0));
    if (details.length > 0) this.addChild(new Spacer(1));
    for (const line of details) {
      const split = line.indexOf("  ");
      const value = split < 0 ? this.theme.fg("warning", line)
        : this.theme.fg("muted", line.slice(0, split) + "  ") + this.theme.fg("text", line.slice(split + 2));
      this.addChild(new Text(value, 0, 0));
    }
    if (argumentLines.length > 0) this.addPreview(argumentLines, text.arguments);
    this.addPreview(previewLines, previewTitle);
    this.addChild(new Spacer(1));
    this.addChild(new ApprovalPreviewRule(this.theme));
    this.addChild(new Spacer(1));
    this.addChild(this.listContainer);
    this.updateList();
    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.fg("muted", text.help), 0, 0));
    this.addChild(new DynamicBorder());
  }

  private addPreview(lines: readonly DiffLine[], title: string): void {
    this.addChild(new Spacer(1));
    const box = new Box(1, 0, value => this.theme.bg("customMessageBg", value));
    box.addChild(new Text(this.theme.fg("accent", this.theme.bold(title)), 0, 0));
    for (const line of lines) {
      const prefix = line.lineNumber === undefined ? "" : String(line.lineNumber).padStart(4, " ") + " │ ";
      const color = line.kind === "add" ? "success" : line.kind === "remove" ? "error" : "text";
      const marker = line.lineNumber !== undefined ? "" : line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "";
      box.addChild(new Text(this.theme.fg("muted", prefix) + this.theme.fg(color, marker + line.text), 0, 0));
    }
    this.addChild(box);
  }

  private updateList(): void {
    this.listContainer.clear();
    for (let i = 0; i < this.options.length; i++) {
      const active = i === this.selectedIndex;
      const label = this.options[i]!;
      const line = this.theme.fg(active ? "accent" : "text", active ? this.theme.bold(label) : label);
      this.listContainer.addChild(new Text((active ? this.theme.fg("accent", "❯ ") : "  ") + line, 0, 0,
        active ? value => this.theme.bg("selectedBg", value) : undefined));
    }
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
      this.selectedIndex = this.selectedIndex <= 0 ? this.options.length - 1 : this.selectedIndex - 1;
      this.updateList();
    } else if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
      this.selectedIndex = (this.selectedIndex + 1) % this.options.length;
      this.updateList();
    } else if ((this.keybindings.matches(data, "tui.select.confirm") || data === "\n") && this.selectedIndex >= 0) {
      this.onSelect(this.options[this.selectedIndex]!);
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.onCancel();
    }
  }
}


export class PiHumanUI implements HumanUI {
  constructor(private readonly ctx: ExtensionContext, private readonly text: ApprovalText) {}

  async select(request: HumanPromptRequest): Promise<HumanChoice> {
    const { ctx, text } = this;
    if (!ctx.hasUI || request.signal.aborted) return "cancel";
    const scopeSuffix = request.scope === undefined ? "" : `: ${request.scope}`;
    const allowSessionChoice = `${text.allowSession}${scopeSuffix}`;
    const denySessionChoice = `${text.denySession}${scopeSuffix}`;
    const choices = request.canRemember
      ? [text.approveOnce, text.deny, allowSessionChoice, denySessionChoice]
      : [text.approveOnce, text.deny];
    let cancelPrompt: (() => void) | undefined;
    let picked: string | undefined;
    try {
      picked = await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
        tui.setClearOnShrink(true);
        let settled = false;
        const finish = (value?: string): void => {
          if (settled) return;
          settled = true;
          if (cancelPrompt !== undefined) request.signal.removeEventListener("abort", cancelPrompt);
          done(value);
        };
        cancelPrompt = () => finish(undefined);
        request.signal.addEventListener("abort", cancelPrompt, { once: true });
        if (request.signal.aborted) finish(undefined);
        const title = renderHumanTitle(request, ctx.cwd, (value) =>
          theme.fg("warning", theme.bold(value)) + (theme.getFgAnsi?.("accent") ?? ""), text);
        const preview = buildApprovalPreview(request, ctx.cwd, text);
        return new HumanApprovalSelectorComponent(
          title.split("\n"),
          preview,
          approvalPreviewTitle(request, text),
          choices,
          theme,
          keybindings,
          (option) => finish(option),
          () => finish(undefined),
          request.call.toolName === "write" || approvalPreviewTitle(request, text) === text.arguments ? [] : plainPreviewLines(request.call.arguments),
          text,
        );
      });
    } catch {
      return "cancel";
    } finally {
      if (cancelPrompt !== undefined) request.signal.removeEventListener("abort", cancelPrompt);
    }
    return picked === text.approveOnce ? "approve"
      : picked === allowSessionChoice ? "approve-session"
      : picked === text.deny ? "deny"
      : picked === denySessionChoice ? "deny-session"
      : "cancel";
  }
}
