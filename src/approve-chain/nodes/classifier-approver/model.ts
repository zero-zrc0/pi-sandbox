import type { ClassifierApi, ClassifierModel } from "@earendil-works/pi-ai";

export type DecisionClassifierProfile =
  | {
      readonly kind: "pi-classifier";
      readonly model: ClassifierModel<ClassifierApi>;
      readonly timeoutMs: number;
      readonly contextBudgetTokens: number;
      readonly allowConfidenceThreshold: number;
      readonly denyConfidenceThreshold: number;
    }
  | {
      readonly kind: "custom";
      readonly url: string;
      readonly modelId: string;
      readonly apiKey?: string;
      readonly sendModel?: boolean;
      readonly timeoutMs: number;
      readonly contextBudgetTokens: number;
      readonly allowConfidenceThreshold: number;
      readonly denyConfidenceThreshold: number;
    };
