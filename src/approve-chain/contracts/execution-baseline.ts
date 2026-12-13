import type { ReasonCode } from "./decision-reasons";

export interface EffectiveBaselineGrant {
  readonly path: string;
  readonly access: "read" | "write";
  readonly granularity: "file" | "directory";
}

export interface EffectiveBaselineRestriction extends EffectiveBaselineGrant {
  /** Stable chain reason for a host-derived restriction, such as a protected path. */
  readonly reasonCode: ReasonCode;
}

/** Host-derived file reach; the chain compares it with already-projected access facts. */
export interface ChainEffectiveBaseline {
  readonly network?: "all" | "none" | "destinations";
  readonly filesystem: readonly EffectiveBaselineGrant[];
  readonly restrictions?: readonly EffectiveBaselineRestriction[];
}
