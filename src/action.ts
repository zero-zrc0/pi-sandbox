import type { ToolAnnotations, ToolNamespace } from "@earendil-works/pi-coding-agent";

export interface RegisteredToolFacts {
  readonly name: string;
  readonly origin: string;
  readonly revision: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly annotations?: ToolAnnotations;
  readonly namespace?: ToolNamespace;
}
