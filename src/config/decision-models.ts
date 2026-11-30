import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export interface DecisionModel {
  readonly provider: string;
  readonly model: string;
  readonly url: string;
  readonly apiKey?: string;
}

type ReadResult =
  | { readonly ok: true; readonly models: readonly DecisionModel[] }
  | { readonly ok: false; readonly message: string };

export function readDecisionModels(filePath: string): ReadResult {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, models: [] };
    return { ok: false, message: `could not read decision models: ${(error as Error).message}` };
  }
  if (!Array.isArray(value)) return { ok: false, message: "decision models file has an invalid format" };
  const models: DecisionModel[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: "decision models file has an invalid format" };
    }
    const model = item as Record<string, unknown>;
    if (typeof model.provider !== "string" || model.provider.trim() === "" ||
      typeof model.model !== "string" || model.model.trim() === "" ||
      typeof model.url !== "string" || model.url.trim() === "" ||
      (model.apiKey !== undefined && typeof model.apiKey !== "string")) {
      return { ok: false, message: "decision models file has an invalid format" };
    }
    models.push({
      provider: model.provider,
      model: model.model,
      url: model.url,
      ...(model.apiKey === undefined ? {} : { apiKey: model.apiKey }),
    });
  }
  return { ok: true, models };
}

export function saveDecisionModel(filePath: string, model: DecisionModel): { ok: true } | { ok: false; message: string } {
  const loaded = readDecisionModels(filePath);
  if (!loaded.ok) return loaded;
  const models = [...loaded.models];
  const index = models.findIndex(item => item.provider === model.provider && item.model === model.model);
  const previous = index < 0 ? undefined : models[index];
  const next = { ...model, ...(model.apiKey === undefined && previous?.apiKey !== undefined ? { apiKey: previous.apiKey } : {}) };
  if (index < 0) models.push(next);
  else models[index] = next;

  const directory = dirname(filePath);
  const temporaryPath = join(directory, `.${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`);
  let handle: number | undefined;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    handle = openSync(temporaryPath, "wx", 0o600);
    writeSync(handle, `${JSON.stringify(models, null, 2)}\n`);
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    renameSync(temporaryPath, filePath);
    return { ok: true };
  } catch (error) {
    if (handle !== undefined) {
      try { closeSync(handle); } catch {}
    }
    try { unlinkSync(temporaryPath); } catch {}
    return { ok: false, message: `could not save decision model: ${(error as Error).message}` };
  }
}
