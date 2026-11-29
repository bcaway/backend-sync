import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SYNC_SECRET = Deno.env.get("SYNC_SECRET") || "";
const ADMIN_API_KEY = Deno.env.get("ADMIN_API_KEY") || "";
const NOTIFICATION_BACKEND_URL =
  Deno.env.get("NOTIFICATION_BACKEND_URL") ||
  "https://bcaway-notifications.tjaynj.workers.dev";

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
);

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-key",
};

function secureCompare(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!a || !b || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders,
    },
  });
}

function getTodayInNewYork(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function normalizePeriods(rawValue: string): string {
  if (!rawValue) return "";
  const lower = rawValue.trim().toLowerCase();
  if (lower === "all" || lower === "all day") return "all";

  const periods = new Set<string>();
  const cleaned = lower
    .replace(/^periods?:?\s*/i, "")
    .replace(/[\u2013\u2014]/g, "-");
  const tokens = cleaned.split(",").map((s) => s.trim()).filter(Boolean);

  for (const token of tokens) {
    if (token === "all" || token === "all day") return "all";
    if (token === "igs") {
      periods.add("igs");
      continue;
    }
    const rangeMatch = token.match(/^([1-9])\s*-\s*([1-9])$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      const min = Math.min(start, end);
      const max = Math.max(start, end);
      for (let p = min; p <= max; p++) periods.add(String(p));
      continue;
    }
    if (/^[1-9]$/.test(token)) {
      periods.add(token);
    }
  }

  if (periods.size >= 10) return "all";
  return [
    ...(periods.has("igs") ? ["igs"] : []),
    ...Array.from({ length: 9 }, (_, i) => String(i + 1)).filter((p) => periods.has(p)),
  ].join(", ");
}

async function verifyAdminRequest(req: Request): Promise<boolean> {
  const headerAdminKey = req.headers.get("x-admin-key")?.trim() || "";
  const authorization = req.headers.get("Authorization") || "";
  const bearerToken = authorization.replace(/^Bearer\s+/i, "").trim();

  const candidate = headerAdminKey || bearerToken;
  if (!candidate) return false;

  const cleanCandidate = candidate.replace(/[\s\r\n\t]+/g, "");
  const cleanAdminSecret = ADMIN_API_KEY.replace(/[\s\r\n\t]+/g, "");
  const cleanSyncSecret = SYNC_SECRET.replace(/[\s\r\n\t]+/g, "");
  const unquotedSyncSecret = cleanSyncSecret.replace(/^["']+|["']+$/g, "");
  const cleanServiceRole = (SUPABASE_SERVICE_ROLE_KEY || "").replace(/[\s\r\n\t]+/g, "");

  if (
    (cleanServiceRole && secureCompare(cleanCandidate, cleanServiceRole)) ||
    (cleanAdminSecret && secureCompare(cleanCandidate, cleanAdminSecret)) ||
    (cleanSyncSecret && secureCompare(cleanCandidate, cleanSyncSecret)) ||
    (unquotedSyncSecret && secureCompare(cleanCandidate, unquotedSyncSecret))
  ) {
    return true;
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const workerUrl = `${NOTIFICATION_BACKEND_URL.replace(/\/+$/, "")}/admin/stats`;
    const resp = await fetch(workerUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${candidate}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (resp.ok) {
      const json = (await resp.json().catch(() => null)) as { valid?: boolean } | null;
      return Boolean(json?.valid);
    }
  } catch (err) {
    console.warn("Worker admin key verification fallback failed:", err);
  }

  return false;
}

interface AuthUserSummary {
  id: string;
  email: string;
  displayName: string;
  createdAt?: string;
  lastSignInAt?: string;
}

async function fetchAllAuthUsers(): Promise<Map<string, AuthUserSummary>> {
  const usersMap = new Map<string, AuthUserSummary>();
  let page = 1;
  const perPage = 1000;

  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({
      page,
      perPage,
    });

    if (error || !data?.users || data.users.length === 0) {
      break;
    }

    for (const u of data.users) {
      const meta = (u.user_metadata || {}) as Record<string, unknown>;
      const rawName =
        (typeof meta.full_name === "string" && meta.full_name) ||
        (typeof meta.name === "string" && meta.name) ||
        (typeof meta.display_name === "string" && meta.display_name) ||
        "";
      usersMap.set(u.id, {
        id: u.id,
        email: u.email || "",
        displayName: rawName.trim(),
        createdAt: u.created_at,
        lastSignInAt: u.last_sign_in_at,
      });
    }

    if (data.users.length < perPage) {
      break;
    }
    page += 1;
  }

  return usersMap;
}

type AdminBoardPayload =
  | { action: "list_board" }
  | { action: "update_post"; postId: string; periodsImpacted: string; targetDate?: string }
  | { action: "delete_post"; postId: string }
  | { action: "apply_report"; reportId: string }
  | { action: "dismiss_report"; reportId: string }
  | { action: "list_users"; search?: string }
  | { action: "ban_user"; userId: string; email?: string; reason?: string }
  | { action: "unban_user"; userId: string }
  | { action: "cleanup_expired" };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const isAuthorized = await verifyAdminRequest(req);
    if (!isAuthorized) {
      return jsonResponse({ error: "Unauthorized: Invalid admin key" }, 401);
    }

    const payload = (await req.json()) as AdminBoardPayload;
    if (!payload || !payload.action) {
      return jsonResponse({ error: "Invalid payload: action is required" }, 400);
    }

    const today = getTodayInNewYork();

    switch (payload.action) {
      case "list_board": {
        const [postsRes, reportsRes, bannedRes, usersMap] = await Promise.all([
          supabase
            .from("absence_board_posts")
            .select("id, teacher_id, teacher_name, target_date, periods_impacted, submitted_by, status, created_at, updated_at")
            .eq("status", "active")
            .gt("target_date", today)
            .order("target_date", { ascending: true })
            .order("teacher_name", { ascending: true }),
          supabase
            .from("absence_board_reports")
            .select("id, post_id, user_id, report_type, suggested_periods, reason, status, created_at")
            .eq("status", "pending")
            .order("created_at", { ascending: false }),
          supabase
            .from("banned_users")
            .select("user_id, email, reason, banned_at"),
          fetchAllAuthUsers(),
        ]);

        if (postsRes.error) {
          return jsonResponse({ error: postsRes.error.message }, 500);
        }
        if (reportsRes.error) {
          return jsonResponse({ error: reportsRes.error.message }, 500);
        }

        const bannedMap = new Map<string, { email: string; reason: string | null; banned_at: string }>();
        for (const b of bannedRes.data || []) {
          bannedMap.set(b.user_id, {
            email: b.email,
            reason: b.reason,
            banned_at: b.banned_at,
          });
        }

        const postsById = new Map<string, any>();
        const posts = (postsRes.data || []).map((row) => {
          const poster = usersMap.get(row.submitted_by);
          const item = {
            id: row.id,
            teacherId: row.teacher_id,
            teacherName: row.teacher_name,
            targetDate: row.target_date,
            periodsImpacted: row.periods_impacted,
            submittedBy: row.submitted_by,
            submittedByEmail: poster?.email || "Unknown user",
            submittedByName: poster?.displayName || "",
            isPosterBanned: bannedMap.has(row.submitted_by),
            status: row.status,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
          postsById.set(row.id, item);
          return item;
        });

        const reports = (reportsRes.data || [])
          .filter((r) => postsById.has(r.post_id))
          .map((r) => {
            const reporter = usersMap.get(r.user_id);
            const post = postsById.get(r.post_id);
            return {
              id: r.id,
              postId: r.post_id,
              userId: r.user_id,
              reporterEmail: reporter?.email || "Unknown user",
              reporterName: reporter?.displayName || "",
              isReporterBanned: bannedMap.has(r.user_id),
              reportType: r.report_type,
              suggestedPeriods: r.suggested_periods,
              reason: r.reason,
              status: r.status,
              createdAt: r.created_at,
              post: {
                id: post.id,
                teacherName: post.teacherName,
                targetDate: post.targetDate,
                periodsImpacted: post.periodsImpacted,
              },
            };
          });

        return jsonResponse({
          success: true,
          posts,
          reports,
          bannedCount: bannedMap.size,
        });
      }

      case "update_post": {
        const { postId, periodsImpacted, targetDate } = payload;
        if (!postId || !periodsImpacted) {
          return jsonResponse({ error: "postId and periodsImpacted are required" }, 400);
        }

        const normalizedPeriods = normalizePeriods(periodsImpacted);
        if (!normalizedPeriods) {
          return jsonResponse({ error: "Invalid periodsImpacted value" }, 400);
        }

        const updatePayload: Record<string, unknown> = {
          periods_impacted: normalizedPeriods,
          updated_at: new Date().toISOString(),
        };

        if (targetDate) {
          if (targetDate <= today) {
            return jsonResponse({ error: "Target date must be after today" }, 400);
          }
          updatePayload.target_date = targetDate;
        }

        const { error: updateError } = await supabase
          .from("absence_board_posts")
          .update(updatePayload)
          .eq("id", postId);

        if (updateError) {
          return jsonResponse({ error: updateError.message }, 400);
        }

        // Resolve any pending change_periods reports for this post
        await supabase
          .from("absence_board_reports")
          .update({
            status: "resolved",
            resolved_at: new Date().toISOString(),
          })
          .eq("post_id", postId)
          .eq("report_type", "change_periods")
          .eq("status", "pending");

        return jsonResponse({ success: true, postId, periodsImpacted: normalizedPeriods });
      }

      case "delete_post": {
        const { postId } = payload;
        if (!postId) {
          return jsonResponse({ error: "postId is required" }, 400);
        }

        const { error } = await supabase
          .from("absence_board_posts")
          .delete()
          .eq("id", postId);

        if (error) {
          return jsonResponse({ error: error.message }, 500);
        }

        return jsonResponse({ success: true, deleted: postId });
      }

      case "apply_report": {
        const { reportId } = payload;
        if (!reportId) {
          return jsonResponse({ error: "reportId is required" }, 400);
        }

        const { data: report, error: fetchErr } = await supabase
          .from("absence_board_reports")
          .select("id, post_id, report_type, suggested_periods, status")
          .eq("id", reportId)
          .single();

        if (fetchErr || !report) {
          return jsonResponse({ error: fetchErr?.message || "Report not found" }, 404);
        }

        if (report.report_type === "delete") {
          const { error: delErr } = await supabase
            .from("absence_board_posts")
            .delete()
            .eq("id", report.post_id);

          if (delErr) {
            return jsonResponse({ error: delErr.message }, 500);
          }
          return jsonResponse({ success: true, actionApplied: "delete", postId: report.post_id });
        }

        if (report.report_type === "change_periods") {
          const nextPeriods = normalizePeriods(report.suggested_periods || "");
          if (!nextPeriods) {
            return jsonResponse({ error: "Report has invalid suggested_periods" }, 400);
          }

          const { error: updErr } = await supabase
            .from("absence_board_posts")
            .update({
              periods_impacted: nextPeriods,
              updated_at: new Date().toISOString(),
            })
            .eq("id", report.post_id);

          if (updErr) {
            return jsonResponse({ error: updErr.message }, 500);
          }

          await supabase
            .from("absence_board_reports")
            .update({
              status: "resolved",
              resolved_at: new Date().toISOString(),
            })
            .eq("post_id", report.post_id)
            .eq("status", "pending");

          return jsonResponse({
            success: true,
            actionApplied: "change_periods",
            postId: report.post_id,
            periodsImpacted: nextPeriods,
          });
        }

        return jsonResponse({ error: "Unsupported report_type" }, 400);
      }

      case "dismiss_report": {
        const { reportId } = payload;
        if (!reportId) {
          return jsonResponse({ error: "reportId is required" }, 400);
        }

        const { error } = await supabase
          .from("absence_board_reports")
          .update({
            status: "dismissed",
            resolved_at: new Date().toISOString(),
          })
          .eq("id", reportId);

        if (error) {
          return jsonResponse({ error: error.message }, 500);
        }

        return jsonResponse({ success: true, dismissed: reportId });
      }

      case "list_users": {
        const search = (payload.search || "").trim().toLowerCase();
        const [usersMap, bannedRes] = await Promise.all([
          fetchAllAuthUsers(),
          supabase
            .from("banned_users")
            .select("user_id, email, reason, banned_at"),
        ]);

        const bannedMap = new Map<string, { reason: string | null; banned_at: string }>();
        for (const b of bannedRes.data || []) {
          bannedMap.set(b.user_id, {
            reason: b.reason,
            banned_at: b.banned_at,
          });
        }

        let users = Array.from(usersMap.values()).map((u) => {
          const ban = bannedMap.get(u.id);
          return {
            id: u.id,
            email: u.email,
            displayName: u.displayName,
            createdAt: u.createdAt,
            lastSignInAt: u.lastSignInAt,
            isBanned: Boolean(ban),
            bannedAt: ban?.banned_at || null,
            banReason: ban?.reason || null,
          };
        });

        if (search) {
          users = users.filter(
            (u) =>
              u.email.toLowerCase().includes(search) ||
              u.displayName.toLowerCase().includes(search),
          );
        }

        users.sort((a, b) => {
          if (a.isBanned !== b.isBanned) return a.isBanned ? -1 : 1;
          return a.email.localeCompare(b.email);
        });

        return jsonResponse({ success: true, users });
      }

      case "ban_user": {
        const { userId, reason } = payload;
        if (!userId) {
          return jsonResponse({ error: "userId is required" }, 400);
        }

        let email = (payload.email || "").trim();
        if (!email) {
          const { data: userData } = await supabase.auth.admin.getUserById(userId);
          email = userData?.user?.email || "";
        }

        const { error } = await supabase.from("banned_users").upsert({
          user_id: userId,
          email: email || "unknown@bergen.org",
          reason: reason?.trim() || "Restricted by administrator",
          banned_at: new Date().toISOString(),
        });

        if (error) {
          return jsonResponse({ error: error.message }, 500);
        }

        return jsonResponse({ success: true, bannedUserId: userId });
      }

      case "unban_user": {
        const { userId } = payload;
        if (!userId) {
          return jsonResponse({ error: "userId is required" }, 400);
        }

        const { error } = await supabase
          .from("banned_users")
          .delete()
          .eq("user_id", userId);

        if (error) {
          return jsonResponse({ error: error.message }, 500);
        }

        return jsonResponse({ success: true, unbannedUserId: userId });
      }

      case "cleanup_expired": {
        const { error, count } = await supabase
          .from("absence_board_posts")
          .delete({ count: "exact" })
          .lte("target_date", today);

        if (error) {
          return jsonResponse({ error: error.message }, 500);
        }

        return jsonResponse({ success: true, deletedCount: count ?? 0, today });
      }

      default:
        return jsonResponse({ error: "Unsupported action" }, 400);
    }
  } catch (error) {
    console.error("Unexpected error in admin-board:", error);
    return jsonResponse(
      {
        error: "Internal server error",
        details: error instanceof Error ? error.message : String(error),
      },
      500,
    );
  }
});
