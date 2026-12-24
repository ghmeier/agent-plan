export interface PlanConfig {
  branch: string; // git branch name, default "apl"
  /** Git remote the docs branch syncs with, default "origin". Null keeps docs local. */
  remote: string | null;
  /** The first doc kept docs local. `apl init` and `apl share` save a choice without this. */
  notChosen?: boolean;
}

/** The docs store in the main checkout, and the symlink to it in every other one. */
export const STORE_LINK_NAME = ".apl";

export const DEFAULT_CONFIG: PlanConfig = {
  branch: "apl",
  remote: "origin",
};
