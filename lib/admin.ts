import { apiFetch } from "@/lib/api";
import { createAdminApi } from "@/lib/admin-api";

/**
 * The Admin Panel's API client bound to the app's authenticated fetch: the bearer token is
 * attached, and a 401 on a token-bearing request surfaces as `SessionExpiredError` (not wrapped by
 * the client). Kept apart from lib/admin-api.ts so that module stays free of runtime imports and
 * can be tested directly with a stub fetcher.
 */
export const adminApi = createAdminApi(apiFetch);
