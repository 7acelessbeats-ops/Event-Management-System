import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

/** All migration folders in apply order. Add new packages' folders here. */
export const MIGRATION_DIRS: readonly string[] = [
  resolve(here, "../../outbox/migrations"),
  resolve(here, "../migrations"),
];
