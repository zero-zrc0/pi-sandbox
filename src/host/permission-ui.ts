/**
 * Host interaction surface.
 *
 * Every prompt the extension shows belongs here: the notification wrapper, the
 * option selector, the line prompt, the approver and classifier pickers, the
 * experiments checklist, the read-only status pages and the OS Sandbox runtime
 * download dialog. The module only reads the Pi context it is handed; approval
 * decisions stay in the approval core.
 */
import { join } from "node:path";
import {
  DynamicBorder,
  getAgentDir,
  getSelectListTheme,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Container, Input, SelectList, Spacer, Text } from "@earendil-works/pi-tui";
import { describeNode } from "#approve-chain/contracts";
import { resolveGlobalExtensionConfigDir } from "#config/config-paths";
import { readDecisionModels, saveDecisionModel } from "#config/decision-models";
import { applyChatEndpoint, applyClassifierEndpoint, listModelsJsonProviders } from "#config/models-json";
import type { ExperimentJudge } from "#config/experiments";
import type { RuntimeResourceEntry } from "#sandbox/services/runtime/runtime-catalog";
import type { RuntimeDownloadProgress } from "#sandbox/services/runtime/runtime-download";
import type { SandboxRuntimeManager } from "#sandbox/services/runtime/runtime-manager";
import { formatPiSandboxError } from "../error-format";

export function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" = "warning"): void {
  try {
    ctx.ui.notify(level === "warning" ? formatPiSandboxError(message) : message, level);
  } catch {
    return;
  }
}

function formatRuntimeBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? Math.floor(value) : value.toFixed(1)} ${units[unit]}`;
}
interface RuntimeDownloadProgressDialog {
  readonly closed: Promise<void>;
  update(progress: RuntimeDownloadProgress): void;
  finish(ready: boolean): void;
}

function showRuntimeDownloadProgress(
  ctx: ExtensionContext,
  release: RuntimeResourceEntry,
): RuntimeDownloadProgressDialog {
  let updateProgress: (progress: RuntimeDownloadProgress) => void = () => undefined;
  let finishProgress: (ready: boolean) => void = () => undefined;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const custom = ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    let progress: RuntimeDownloadProgress = { receivedBytes: 0, totalBytes: release.archiveSizeBytes };
    class RuntimeDownloadProgressView extends Container {
      private percent = 0;
      private completed = false;
      private message = "Downloading from GitHub";

      constructor() {
        super();
        this.renderProgress();
      }

      update(next: RuntimeDownloadProgress): void {
        progress = next;
        const percent = Math.min(100, Math.floor(next.receivedBytes * 100 / next.totalBytes));
        if (percent === this.percent) return;
        this.percent = percent;
        if (percent === 100) this.message = "Verifying and installing runtime";
        this.renderProgress();
      }

      finish(ready: boolean): void {
        if (this.completed) return;
        this.completed = true;
        if (ready) {
          progress = { receivedBytes: release.archiveSizeBytes, totalBytes: release.archiveSizeBytes };
          this.percent = 100;
          this.message = "OS Sandbox runtime ready";
        } else {
          this.message = "Runtime installation failed";
        }
        this.renderProgress();
        setTimeout(() => {
          done();
          resolveClosed();
        }, 500);
      }

      handleInput(_keyData: string): void {}

      private renderProgress(): void {
        const width = 20;
        const filled = Math.floor(this.percent * width / 100);
        const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
        this.clear();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("text", "OS Sandbox runtime"), 1, 0));
        this.addChild(new Text(theme.fg("muted", `${release.platform}/${release.arch} · ${release.version}`), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("text", this.message), 1, 0));
        this.addChild(new Text(theme.fg("accent", `${bar} ${this.percent}%`), 1, 0));
        this.addChild(new Text(theme.fg("muted", `${formatRuntimeBytes(progress.receivedBytes)} / ${formatRuntimeBytes(progress.totalBytes)}`), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
        this.invalidate();
        tui.requestRender();
      }
    }
    const view = new RuntimeDownloadProgressView();
    updateProgress = progress => view.update(progress);
    finishProgress = ready => view.finish(ready);
    return view;
  });
  void custom.then(resolveClosed, resolveClosed);
  return {
    closed,
    update: progress => updateProgress(progress),
    finish: ready => finishProgress(ready),
  };
}

export async function prepareSandboxRuntime(manager: SandboxRuntimeManager, ctx: ExtensionContext) {
  notify(ctx, "Preparing OS Sandbox runtime.", "info");
  let progressDialog: RuntimeDownloadProgressDialog | undefined;
  const state = await manager.prepare({
    workspaceRoot: ctx.cwd,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    confirmDownload: async release => {
      if (!ctx.hasUI || ctx.mode !== "tui") return false;
      const answer = await selectPermissionOption(
        ctx,
        `The local OS Sandbox runtime for ${release.platform}/${release.arch} (${release.version}) is missing. Download it from GitHub?`,
        [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" },
        ],
        ["The archive will be checked against the bundled release catalog."],
      );
      if (answer !== "yes") return false;
      progressDialog = showRuntimeDownloadProgress(ctx, release);
      return true;
    },
    onProgress: progress => progressDialog?.update(progress),
  });
  if (progressDialog !== undefined) {
    progressDialog.finish(state.status === "ready");
    await progressDialog.closed;
  }
  if (state.status !== "ready") {
    notify(ctx, `OS Sandbox unavailable: ${state.status === "unavailable" ? state.reason : "preparation was interrupted"}`, "warning");
  }
  return state;
}
export interface PermissionOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  /** Accent color for the label so action entries stand out from models. */
  readonly color?: "accent" | "warning" | "success" | "error";
}

export function selectPermissionOption(
  ctx: ExtensionContext,
  title: string,
  options: readonly PermissionOption[],
  footer: readonly string[] = [],
  searchable = false,
  hint = "↑↓ move  Enter select  Esc cancel",
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((_tui, theme, keybindings, done) => {
    let settled = false;
    const finish = (value?: string): void => {
      if (settled) return;
      settled = true;
      done(value);
    };
    const listContainer = new Container();
    let list: SelectList | undefined;
    const updateList = (filter: string): void => {
      const query = filter.trim().toLocaleLowerCase();
      const matches = query.length === 0
        ? options
        : options.filter((option) => option.label.toLocaleLowerCase().includes(query));
      listContainer.clear();
      if (matches.length === 0) {
        list = undefined;
        listContainer.addChild(new Text(theme.fg("muted", "No matching models"), 1, 0));
        return;
      }
      list = new SelectList(
        matches.map(({ value, label, description, color }) => ({
          value,
          label: color === undefined ? label : theme.fg(color, label),
          ...(description === undefined ? {} : { description }),
        })),
        Math.min(8, matches.length),
        getSelectListTheme(),
      );
      list.onSelect = (option) => finish(option.value);
      list.onCancel = () => finish(undefined);
      listContainer.addChild(list);
    };
    updateList("");
    const search = searchable
      ? new Input({ prompt: "Search: ", placeholder: "Filter by provider or model", placeholderStyle: (text) => theme.fg("muted", text) })
      : undefined;
    if (search !== undefined) search.focused = true;

    class PermissionOptionSelector extends Container {
      constructor() {
        super();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        for (const line of title.split("\n")) this.addChild(new Text(theme.fg("text", line), 1, 0));
        this.addChild(new Spacer(1));
        if (search !== undefined) {
          this.addChild(search);
          this.addChild(new Spacer(1));
        }
        this.addChild(listContainer);
        if (footer.length > 0) this.addChild(new Spacer(1));
        for (const line of footer) this.addChild(new Text(theme.fg("muted", line), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("muted", hint), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
      }

      handleInput(keyData: string): void {
        if (keybindings.matches(keyData, "tui.select.cancel")) {
          finish(undefined);
          return;
        }
        const listKey = keybindings.matches(keyData, "tui.select.up") ||
          keybindings.matches(keyData, "tui.select.down") ||
          keybindings.matches(keyData, "tui.select.confirm");
        if (listKey || search === undefined) {
          list?.handleInput(keyData);
          return;
        }
        if (settled) return;
        search.handleInput(keyData);
        updateList(search.getValue());
      }
    }

    return new PermissionOptionSelector();
  });
}
/** Marker value for the "Add provider" entry in the approver-model pickers. */
export const ADD_PROVIDER = "__add-provider__";

/** Single-line text prompt; Enter submits the line, Esc cancels. */
export async function promptLine(
  ctx: ExtensionContext,
  prompt: string,
  placeholder: string,
): Promise<string | undefined> {
  return ctx.ui.custom((tui, theme, keybindings, done) => {
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      done(value);
    };
    const input = new Input({ prompt, placeholder, placeholderStyle: (text) => theme.fg("muted", text) });
    input.focused = true;
    class LinePrompt extends Container {
      constructor() {
        super();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        this.addChild(input);
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("muted", "Enter submit  Esc cancel"), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
      }

      handleInput(keyData: string): void {
        if (keybindings.matches(keyData, "tui.select.cancel")) {
          finish(undefined);
          return;
        }
        if (keybindings.matches(keyData, "tui.select.confirm")) {
          finish(input.getValue());
          return;
        }
        if (settled) return;
        input.handleInput(keyData);
      }
    }
    return new LinePrompt();
  });
}

/**
 * Add a provider to the agent-level models.json with four sequential
 * prompts: provider id, model id, base URL, API key. A brand-new provider
 * is created with one OpenAI-compatible chat model; an existing one keeps
 * its models (the named model is appended) and only its endpoint is
 * re-pointed. Models defined this way are chat models, so they serve as
 * LLM approver models; a decision (classifier) judge still has to be a
 * classifier model shipped by the provider itself.
 *
 * Returns the provider id that was saved, or undefined when cancelled or
 * rejected.
 */
export async function addProvider(ctx: ExtensionContext): Promise<string | undefined> {
  const providerId = (await promptLine(ctx, "Provider id: ", "e.g. opencode"))?.trim();
  if (providerId === undefined) return undefined;
  if (providerId === "") {
    notify(ctx, "Provider was not saved: a provider id is required.", "warning");
    return undefined;
  }
  const modelName = await promptLine(ctx, "Model id: ", "e.g. jev-1.13");
  if (modelName === undefined) return undefined;
  const baseUrl = await promptLine(ctx, "Base URL: ", "e.g. https://api.example.com/v1");
  if (baseUrl === undefined) return undefined;
  const apiKey = await promptLine(ctx, "API key: ", "Blank keeps the current credential");
  if (apiKey === undefined) return undefined;
  const result = applyChatEndpoint(join(getAgentDir(), "models.json"), {
    providerId,
    baseUrl,
    apiKey,
    ...(modelName.trim() === "" ? {} : { modelId: modelName.trim() }),
  });
  if (!result.ok) {
    notify(ctx, `Provider could not be saved: ${result.message}`);
    return undefined;
  }
  notify(
    ctx,
    "Provider saved to models.json. Open /model once to reload it, then pick the model in /permission settings.",
    "info",
  );
  return providerId;
}

export const ADD_DECISION_MODEL = "__add_decision_model__";
export const SELECT_CURRENT_JUDGE = "__select_current_judge__";

export async function addDecisionModel(ctx: ExtensionContext, filePath: string): Promise<void> {
  const provider = (await promptLine(ctx, "Provider id: ", "e.g. my-classifier"))?.trim();
  if (provider === undefined) return;
  const model = (await promptLine(ctx, "Model id: ", "e.g. decision-model"))?.trim();
  if (model === undefined) return;
  if (!provider || !model) {
    notify(ctx, "Provider id and model id are required.");
    return;
  }
  const piModel = ctx.modelRegistry.findOfType("classifier", provider, model);
  const url = (await promptLine(ctx, piModel ? "Base URL: " : "URL: ", "https://..."))?.trim();
  if (url === undefined) return;
  const apiKey = (await promptLine(ctx, "API key: ", "Blank keeps the current credential"))?.trim();
  if (apiKey === undefined) return;
  if (url) {
    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error("invalid protocol");
    } catch {
      notify(ctx, "Enter a valid HTTP or HTTPS endpoint URL.");
      return;
    }
  } else {
    notify(ctx, "A classifier endpoint URL is required.");
    return;
  }
  if (piModel) {
    const result = applyClassifierEndpoint(join(getAgentDir(), "models.json"), provider, { baseUrl: url, apiKey });
    if (!result.ok) {
      notify(ctx, `Model could not be saved: ${result.message}`);
      return;
    }
    await ctx.modelRegistry.refresh({ allowNetwork: false });
  } else {
    const result = saveDecisionModel(filePath, {
      provider, model, url,
      ...(apiKey ? { apiKey } : {}),
    });
    if (!result.ok) {
      notify(ctx, `Model could not be saved: ${result.message}`);
      return;
    }
  }
  notify(ctx, "Model added. Select it from the list.", "info");
}

export async function selectDecisionJudge(ctx: ExtensionContext, currentJudge?: { type?: string; provider?: string; url?: string; model?: string; apiKey?: string; sendModel?: boolean }): Promise<ExperimentJudge | undefined> {
  const filePath = join(resolveGlobalExtensionConfigDir(getAgentDir()), "decision-models.json");
  await ctx.modelRegistry.refresh({ allowNetwork: false });
  while (true) {
    const addedProviders = new Set(listModelsJsonProviders(join(getAgentDir(), "models.json")));
    const models = ctx.modelRegistry.getModelsOfType("classifier")
      .filter((item) => addedProviders.has(item.provider) ||
        (currentJudge?.type === "pi-classifier" && item.provider === currentJudge.provider && item.id === currentJudge.model));
    const loaded = readDecisionModels(filePath);
    const customModels = loaded.ok ? loaded.models : [];
    const hasCurrentCustom = currentJudge?.type === "custom" &&
      !customModels.some(item => item.url === currentJudge.url && item.model === currentJudge.model);
    const options: { value: string; label: string; color?: "accent" }[] = [
      { value: ADD_DECISION_MODEL, label: "Add model", color: "accent" as const },
    ];
    if (hasCurrentCustom) {
      options.push({ value: SELECT_CURRENT_JUDGE, label: `custom/${currentJudge.model}` });
    }
    options.push(...customModels.map((item, index) => ({ value: `custom:${index}`, label: `${item.provider}/${item.model}` })));
    options.push(...models.map((item, index) => ({
      value: `pi:${index}`,
      label: `${item.provider}/${item.id}`,
    })));
    const selected = await selectPermissionOption(
      ctx,
      "Decision classifier",
      options,
      !loaded.ok ? [loaded.message] : options.length === 1 ? ["No decision models added yet. Use Add model."] : [],
      true,
    );
    if (selected === undefined) return undefined;
    if (selected === ADD_DECISION_MODEL) {
      await addDecisionModel(ctx, filePath);
      continue;
    }
    if (selected === SELECT_CURRENT_JUDGE && currentJudge?.type === "custom" && currentJudge.url && currentJudge.model) {
      return {
        kind: "custom",
        url: currentJudge.url,
        model: currentJudge.model,
        ...(currentJudge.apiKey === undefined ? {} : { apiKey: currentJudge.apiKey }),
        ...(currentJudge.sendModel === undefined ? {} : { sendModel: currentJudge.sendModel }),
      };
    }
    if (selected.startsWith("custom:")) {
      const chosen = customModels[Number(selected.slice(7))];
      if (chosen === undefined) return undefined;
      return { kind: "custom", url: chosen.url, model: chosen.model, sendModel: true, ...(chosen.apiKey === undefined ? {} : { apiKey: chosen.apiKey }) };
    }
    const chosen = selected.startsWith("pi:") ? models[Number(selected.slice(3))] : undefined;
    if (chosen === undefined) return undefined;
    return { provider: chosen.provider, model: chosen.id };
  }
}
/**
 * Read-only node list: each node shows its id and a description of what it
 * does; Enter opens a detail view, Esc returns to the settings menu.
 */
export async function runApprovalNodes(
  ctx: ExtensionContext,
  nodes: readonly { readonly id: string; readonly description?: string }[],
): Promise<void> {
  while (true) {
    const picked = await selectPermissionOption(
      ctx,
      "Approval nodes",
      nodes.map((node) => ({ value: node.id, label: node.id, description: describeNode(node) })),
      nodes.length === 0 ? ["No effective approval nodes."] : [],
      false,
      "Enter details  Esc close",
    );
    if (picked === undefined) return;
    const node = nodes.find((candidate) => candidate.id === picked);
    if (node === undefined) continue;
    await showStatusView(ctx, [
      node.id,
      "",
      describeNode(node),
    ].join("\n"));
  }
}

/** Read-only status page; any key returns to the settings menu. */
export function showStatusView(ctx: ExtensionContext, text: string): Promise<void> {
  return ctx.ui.custom<void>((_tui, theme, _keybindings, done) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      done();
    };
    class StatusView extends Container {
      constructor() {
        super();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        for (const line of text.split("\n")) this.addChild(new Text(theme.fg("text", line), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("muted", "Esc close"), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
      }

      handleInput(_keyData: string): void {
        finish();
      }
    }
    return new StatusView();
  });
}
export interface ExperimentItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

/**
 * Checklist popup for experiments: Space toggles the highlighted item,
 * Enter confirms with the checked ids, Esc cancels without changes.
 */
export function selectExperiments(
  ctx: ExtensionContext,
  title: string,
  items: readonly ExperimentItem[],
  initial: ReadonlySet<string>,
): Promise<ReadonlySet<string> | undefined> {
  return ctx.ui.custom<ReadonlySet<string> | undefined>((_tui, theme, keybindings, done) => {
    let settled = false;
    const finish = (value?: ReadonlySet<string>): void => {
      if (settled) return;
      settled = true;
      done(value);
    };
    const checked = new Set(initial);
    let index = 0;

    class ExperimentChecklist extends Container {
      private readonly listContainer = new Container();

      constructor() {
        super();
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        for (const line of title.split("\n")) this.addChild(new Text(theme.fg("text", line), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(this.listContainer);
        this.addChild(new Spacer(1));
        this.addChild(new Text(theme.fg("muted", "Space toggle  Enter apply  Esc cancel"), 1, 0));
        this.addChild(new Spacer(1));
        this.addChild(new DynamicBorder());
        this.rebuild();
      }

      private rebuild(): void {
        this.listContainer.clear();
        items.forEach((item, itemIndex) => {
          const cursor = itemIndex === index ? theme.fg("accent", "❯") : " ";
          const box = checked.has(item.id) ? "[x]" : "[ ]";
          const label = itemIndex === index ? theme.fg("accent", item.label) : theme.fg("text", item.label);
          this.listContainer.addChild(new Text(`${cursor} ${box} ${label}`, 1, 0));
        });
        const highlighted = items[index];
        if (highlighted !== undefined) {
          this.listContainer.addChild(new Spacer(1));
          this.listContainer.addChild(new Text(theme.fg("muted", highlighted.description), 1, 0));
        }
      }

      handleInput(keyData: string): void {
        if (keybindings.matches(keyData, "tui.select.cancel")) {
          finish(undefined);
          return;
        }
        if (keybindings.matches(keyData, "tui.select.up")) {
          index = (index - 1 + items.length) % items.length;
          this.rebuild();
          return;
        }
        if (keybindings.matches(keyData, "tui.select.down")) {
          index = (index + 1) % items.length;
          this.rebuild();
          return;
        }
        if (keybindings.matches(keyData, "tui.select.confirm")) {
          finish(new Set(checked));
          return;
        }
        if (keyData === " " && items[index] !== undefined) {
          const id = items[index]!.id;
          if (checked.has(id)) checked.delete(id);
          else checked.add(id);
          this.rebuild();
        }
      }
    }
    return new ExperimentChecklist();
  });
}
