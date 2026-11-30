import { hc } from "hono/client";
import type libraryDuplicates from "../../../../../backend/routes/library/handlers/duplicates.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const libraryDuplicatesClient = hc<typeof libraryDuplicates>(API_BASE_URL, {
  fetch: apiFetch,
}).library;
