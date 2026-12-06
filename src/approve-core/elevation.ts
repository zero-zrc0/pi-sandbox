export interface ToolElevation {
  readonly tier: "default" | "host";
}

export interface ToolElevationRequest {
  readonly reason: string;
  readonly elevation: ToolElevation;
  readonly toolDescription?: string;
  readonly originalArguments?: Readonly<Record<string, unknown>>;
}
