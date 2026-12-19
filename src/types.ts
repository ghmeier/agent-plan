export interface PlanConfig {
  branch: string; // git branch name, default "apl"
  /** Git remote the docs branch syncs with, default "origin". Null keeps docs local. */
  remote: string | null;
}

export const DEFAULT_CONFIG: PlanConfig = {
  branch: "apl",
  remote: "origin",
};
