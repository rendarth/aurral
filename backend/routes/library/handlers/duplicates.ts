import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  deleteLibraryDuplicateFiles,
  getLibraryDuplicatesStatus,
  scanLibraryDuplicates,
} from "../../../services/libraryFiles/duplicates.ts";
import { asAppError } from "../../../../lib/errors.ts";

const deleteInput = v.object({
  paths: v.pipe(v.array(v.string()), v.minLength(1)),
});

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/duplicates/status", requireAuth, requireAdmin, noCache, (c) => {
    return c.json(getLibraryDuplicatesStatus(), 200);
  })
  .get("/duplicates", requireAuth, requireAdmin, noCache, async (c) => {
    try {
      const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
      const result = await scanLibraryDuplicates({ force: refresh });
      return c.json(result, 200);
    } catch (error) {
      const failure = asAppError(error);
      return c.json(
        {
          error: "library_duplicates_failed",
          message: failure?.message || "Failed to scan library duplicates",
        },
        500,
      );
    }
  })
  .post(
    "/duplicates/delete",
    requireAuth,
    requireAdmin,
    validate("json", deleteInput),
    async (c) => {
      try {
        const { paths } = c.req.valid("json");
        const result = await deleteLibraryDuplicateFiles(paths);
        return c.json(result, 200);
      } catch (error) {
        const failure = asAppError(error);
        return c.json(
          {
            error: "library_duplicates_delete_failed",
            message: failure?.message || "Failed to delete duplicate files",
          },
          500,
        );
      }
    },
  );
