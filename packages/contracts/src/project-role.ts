import { z } from "zod";

export const ProjectRoleSchema = z.enum([
  "owner",
  "administrator",
  "editor",
  "researcher",
  "viewer",
]);
