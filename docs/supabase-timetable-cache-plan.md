# Supabase timetable cache implementation plan

## Status

Planning-only draft. This PR intentionally does not change application behavior, database schema, RLS, Data API permissions, secrets, or deployment settings. It records the verified integration gap and the safe implementation contract before code is added.

## Verified current state

- The database already has `public.trains`, `public.train_schedules`, `public.train_stations`, and `public.timetable_sync_logs`.
- `train_schedules` stores one current schedule per train via the partial unique index `train_schedules_one_current_per_train`.
- `train_stations` stores ordered station rows linked to a schedule.
- RLS is enabled on all four tables, and no policies currently exist. The Supabase dashboard reports Data API disabled for these tables.
- The current RailEngine server function fetches route and schedule endpoints and uses a Cloudflare Durable Object cache plus an isolate-local fallback. That cache is not durable timetable storage in Supabase.
- The application currently returns live-reported stations when both timetable endpoints fail or return no rows.

## Intended request flow

1. For a train number, read the current schedule and ordered station rows from Supabase on the server.
2. If a valid cached schedule exists, use it as the timetable baseline and avoid an unnecessary upstream schedule/route request.
3. Refresh only when the stored schedule is stale according to an explicit server-side freshness policy, or when no stored schedule exists.
4. On a successful provider response containing usable station rows, validate and normalize the rows, then atomically persist the train, schedule, and station rows.
5. On provider rate limiting, timeout, or empty/invalid timetable response, retain and return the last known stored schedule. Never replace a populated schedule with an empty response.
6. Keep live running status separate and continue refreshing it according to the existing live-status policy.
7. Record refresh outcomes in `timetable_sync_logs`, including success, rate_limited, failed, and skipped outcomes without storing secrets.

## Security requirements

- Use a server-only Supabase client and a server-only secret (for example, `SUPABASE_SERVICE_ROLE_KEY`) only after confirming the hosting environment supports it. Never place a service-role/secret key in browser code or a `VITE_` variable.
- Do not create public RLS policies or enable Data API access as part of this work.
- Keep RLS enabled. The backend's privileged key must remain server-side and be narrowly scoped operationally.
- Do not add any unauthorized NTES/railway endpoint, scraping, proxy, or data source. Only persist timetable data from a source whose use and retention are authorized.
- Do not add new paid services or change existing provider quotas.

## Implementation and verification checklist

- [ ] Confirm the exact server runtime and secret names for Lovable/Cloudflare and Vercel before wiring credentials.
- [ ] Add a server-only Supabase client with explicit runtime guards.
- [ ] Add typed read/write helpers for current schedule plus ordered stations.
- [ ] Add transactional persistence (RPC or equivalent transaction-safe operation) so a partial write cannot mark an incomplete schedule current.
- [ ] Add stale-cache fallback for rate limits, upstream errors, and empty timetable responses.
- [ ] Add sync-log writes that do not make a successful passenger response fail if logging is unavailable.
- [ ] Add tests for cache hit, stale fallback, successful replacement, empty provider response, rate limit, and live-only refresh.
- [ ] Verify RLS remains enabled and no public policies or public Data API grants are introduced.
- [ ] Run lint, typecheck/build, and relevant tests before marking the PR ready.

## Important data correctness notes

- A train schedule can change over time; keep historical schedule rows and flip `is_current` only after a complete replacement has been validated.
- Use `effective_from`, `effective_to`, and `fetched_at` distinctly; a recently fetched schedule is not automatically proof that its effective dates are current.
- Preserve station sequence, day offset, arrival/departure times, halt duration, and coordinates only when actually supplied by the authorized source. Do not infer or fabricate missing values.
- The unique partial index allows only one current schedule per train; replacement must be performed atomically.
