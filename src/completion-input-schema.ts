import { z } from "zod";
import { TREE_CONTEXT_FIELDS } from "./completion-records.js";

export const treeContextInputSchema = z.strictObject(Object.fromEntries(
  TREE_CONTEXT_FIELDS.map(({ name, guide }) => [name, z.string().optional().describe(guide)]),
)).optional();
