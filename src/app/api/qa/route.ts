import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkQuickAbusive } from "@/utils/moderation";
import { isSupabaseConfigured } from "@/lib/supabase";
import defaultQaStore from "@/data/qa_store.json";
import { getUnifiedVideoIds, getCanonicalVideoId } from "@/utils/videoResolution";
import {
  checkDistributedRateLimit,
  createUserSupabaseClient,
  getSupabaseAdminClient,
  getVerifiedRequestAuth,
  isValidResourceId,
  recordSecurityAuditLog,
  verifyAiReplySignature,
} from "@/lib/serverAuth";
import { SUPERADMIN_EMAILS, type QAReply, type QAItem } from "@/types/qa";

const STORE_PATH = path.join(process.cwd(), "src/data/qa_store.json");
const ALLOWED_CATEGORIES = new Set<QAItem["category"]>([
  "Konsep",
  "Pengiraan",
  "SPM Kertas 2",
  "SPM Kertas 1",
  "Amali",
]);

interface QaQuestionRow {
  id: string;
  video_id: string;
  author_name: string;
  author_role: "pelajar" | "guru" | "rakan";
  category: QAItem["category"];
  question: string;
  likes: number;
  created_at: string;
}

interface QaReplyRow {
  id: string;
  question_id: string;
  author_name: string;
  author_role: "pelajar" | "guru" | "rakan";
  is_ai: boolean;
  is_superadmin: boolean;
  is_verified: boolean;
  text: string;
  likes: number;
  created_at: string;
}

let qaStoreCache: Record<string, QAItem[]> | null = null;

function sanitizeReplyForClient(reply: QAReply): QAReply {
  const email = (reply.authorEmail || "").toLowerCase().trim();
  const isAi = Boolean(reply.isAi) || email === "ai@physflix.internal" || reply.id?.startsWith("reply-ai-");
  const isSuperadmin = !isAi && (Boolean(reply.isSuperadmin) || SUPERADMIN_EMAILS.includes(email));
  const clean: QAReply = {
    ...reply,
    isAi,
    isSuperadmin,
    isVerified: isSuperadmin || isAi ? true : Boolean(reply.isVerified),
  };
  delete clean.authorEmail;
  return clean;
}

function sanitizeQAItemForClient(item: QAItem): QAItem {
  const clean: QAItem = {
    ...item,
    replies: Array.isArray(item.replies) ? item.replies.map(sanitizeReplyForClient) : [],
  };
  delete clean.authorEmail;
  return clean;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "Terkini";
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 2) return "Baru sahaja";
  if (diffMin < 60) return `${diffMin} minit lalu`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} jam lalu`;
  return new Date(ts).toLocaleDateString("ms-MY");
}

function mapRelationalRowsToItems(
  questions: QaQuestionRow[],
  replies: QaReplyRow[],
  normalizeVideoId?: string
): QAItem[] {
  const repliesByQ = new Map<string, QAReply[]>();
  for (const r of replies) {
    const list = repliesByQ.get(r.question_id) || [];
    list.push({
      id: r.id,
      authorName: r.author_name,
      authorRole: r.author_role,
      isAi: Boolean(r.is_ai),
      isSuperadmin: Boolean(r.is_superadmin),
      isVerified: Boolean(r.is_verified),
      text: r.text,
      timestamp: formatRelativeTime(r.created_at),
      createdAt: Date.parse(r.created_at) || Date.now(),
      likes: Number(r.likes) || 0,
    });
    repliesByQ.set(r.question_id, list);
  }

  return questions.map((q) => ({
    id: q.id,
    videoId: normalizeVideoId || q.video_id,
    authorName: q.author_name,
    authorRole: q.author_role,
    timestamp: formatRelativeTime(q.created_at),
    createdAt: Date.parse(q.created_at) || Date.now(),
    category: ALLOWED_CATEGORIES.has(q.category) ? q.category : "Konsep",
    question: q.question,
    likes: Number(q.likes) || 0,
    replies: repliesByQ.get(q.id) || [],
  }));
}

async function fetchRelationalQuestions(
  dbClient: SupabaseClient,
  videoId?: string
): Promise<QAItem[] | null> {
  if (!isSupabaseConfigured) return null;
  try {
    let qQuery = dbClient
      .from("qa_questions")
      .select("id, video_id, author_name, author_role, category, question, likes, created_at")
      .order("created_at", { ascending: false })
      .limit(500);

    if (videoId) {
      const vids = getUnifiedVideoIds(videoId).filter((v) => isValidResourceId(v));
      if (vids.length === 0) return [];
      qQuery = qQuery.in("video_id", vids);
    }

    const { data: qRows, error: qErr } = await qQuery;
    if (qErr) return null; // Table not migrated yet -> allow clean fallback
    const typedQuestions = (qRows || []) as QaQuestionRow[];
    if (typedQuestions.length === 0) return [];

    const qIds = typedQuestions.map((q) => q.id);
    const { data: rRows, error: rErr } = await dbClient
      .from("qa_replies")
      .select("id, question_id, author_name, author_role, is_ai, is_superadmin, is_verified, text, likes, created_at")
      .in("question_id", qIds)
      .order("created_at", { ascending: true });

    if (rErr) return null;
    return mapRelationalRowsToItems(typedQuestions, (rRows || []) as QaReplyRow[], videoId);
  } catch {
    return null;
  }
}

function loadBundledBaseline(): Record<string, QAItem[]> {
  if (qaStoreCache) return qaStoreCache;
  let primaryStore: Record<string, QAItem[]> = {};
  try {
    primaryStore = JSON.parse(JSON.stringify(defaultQaStore)) || {};
  } catch {
    primaryStore = {};
  }
  try {
    if (fs.existsSync(STORE_PATH)) {
      const data = fs.readFileSync(STORE_PATH, "utf-8");
      const diskStore = JSON.parse(data) || {};
      primaryStore = { ...primaryStore, ...diskStore };
    }
  } catch {
    // Expected in serverless runtimes
  }
  qaStoreCache = primaryStore;
  return qaStoreCache;
}

function mergeQuestionLists(baseline: QAItem[], cloud: QAItem[]): QAItem[] {
  const merged = new Map<string, QAItem>();
  for (const q of baseline) merged.set(q.id, sanitizeQAItemForClient(q));
  for (const cq of cloud) {
    const existing = merged.get(cq.id);
    if (existing) {
      const replyMap = new Map<string, QAReply>();
      (existing.replies || []).forEach((r) => replyMap.set(r.id, r));
      (cq.replies || []).forEach((r) => replyMap.set(r.id, r));
      merged.set(cq.id, {
        ...existing,
        ...cq,
        replies: Array.from(replyMap.values()),
      });
    } else {
      merged.set(cq.id, sanitizeQAItemForClient(cq));
    }
  }
  const items = Array.from(merged.values());
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}

function getLocalBaselineForVideo(videoId?: string): QAItem[] {
  const store = loadBundledBaseline();
  const raw: QAItem[] = [];

  if (videoId) {
    for (const vid of getUnifiedVideoIds(videoId)) {
      if (Array.isArray(store[vid])) raw.push(...store[vid]);
    }
  } else {
    for (const items of Object.values(store)) {
      if (Array.isArray(items)) raw.push(...items);
    }
  }

  const seen = new Set<string>();
  return raw
    .filter((item) => {
      if (!item?.id || seen.has(item.id)) return false;
      seen.add(item.id);
      return (
        !item.id.startsWith("qa-gen-") &&
        !item.id.startsWith("qa-1-") &&
        !item.id.startsWith("qa-2-") &&
        !item.id.startsWith("qa-3-") &&
        !item.id.startsWith("qa-4-") &&
        !item.id.startsWith("qa-5-") &&
        !checkQuickAbusive(item.question).isAbusive
      );
    })
    .map(sanitizeQAItemForClient);
}

// GET: Fetch questions for a video (authenticated) or all questions (verified superadmin + AAL2 if enrolled)
export async function GET(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const videoId = searchParams.get("videoId");
    const isAll = searchParams.get("all") === "true";
    const dbClient = getSupabaseAdminClient() || createUserSupabaseClient(auth.token);

    if (isAll) {
      if (auth.mfaRequired) {
        return NextResponse.json({ error: "Pengesahan 2FA (AAL2) diperlukan.", code: "MFA_REQUIRED" }, { status: 403 });
      }
      if (!auth.isSuperAdmin) {
        return NextResponse.json(
          { error: "Akses ditolak: Hanya Superadmin dibenarkan memuatkan semua soalan." },
          { status: 403 }
        );
      }

      const baseline = getLocalBaselineForVideo();
      const cloud = (await fetchRelationalQuestions(dbClient)) || [];
      const allQuestions = mergeQuestionLists(baseline, cloud);
      return NextResponse.json({ questions: allQuestions, total: allQuestions.length });
    }

    if (!isValidResourceId(videoId)) {
      return NextResponse.json({ error: "videoId yang sah diperlukan." }, { status: 400 });
    }

    const baseline = getLocalBaselineForVideo(videoId);
    const cloud = (await fetchRelationalQuestions(dbClient, videoId)) || [];
    const merged = mergeQuestionLists(baseline, cloud);
    return NextResponse.json({ questions: merged });
  } catch (err) {
    console.error("Error in GET /api/qa:", err);
    return NextResponse.json({ questions: [] }, { status: 200 });
  }
}

// POST: Add question, add reply, like (strictly authenticated + distributed rate limited + relational tables)
export async function POST(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
    }

    const limit = await checkDistributedRateLimit(`qa-post:${auth.user.id}`, 40, 10 * 60 * 1000);
    if (!limit.allowed) {
      return NextResponse.json(
        { error: "Terlalu banyak aktiviti Q&A. Sila tunggu sebentar." },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } }
      );
    }

    const body = await req.json();
    const { action, videoId } = body || {};

    if (!isValidResourceId(videoId)) {
      return NextResponse.json({ error: "videoId yang sah diperlukan." }, { status: 400 });
    }

    const adminClient = getSupabaseAdminClient();
    const dbClient = adminClient || createUserSupabaseClient(auth.token);
    const canonicalVideoId = getCanonicalVideoId(videoId);
    const verifiedDisplayName = String(
      auth.user.user_metadata?.full_name ||
        auth.user.user_metadata?.name ||
        auth.email.split("@")[0] ||
        "Pelajar"
    )
      .trim()
      .slice(0, 100);

    if (action === "add_question") {
      const { question, authorName, category } = body;
      if (!question || typeof question !== "string" || !question.trim()) {
        return NextResponse.json({ error: "Question text is required" }, { status: 400 });
      }

      const cleanQuestion = question.trim().slice(0, 2000);
      const quickCheck = checkQuickAbusive(cleanQuestion);
      if (quickCheck.isAbusive && !auth.isSuperAdmin) {
        return NextResponse.json(
          { error: "Komen mengandungi unsur yang tidak sopan atau tidak relevan.", isAbusive: true },
          { status: 400 }
        );
      }

      const safeCategory: QAItem["category"] = ALLOWED_CATEGORIES.has(category) ? category : "Konsep";
      const safeAuthorName =
        typeof authorName === "string" && authorName.trim()
          ? authorName.trim().slice(0, 100)
          : verifiedDisplayName;

      const newId = `qa-real-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const nowIso = new Date().toISOString();
      const newItem: QAItem = {
        id: newId,
        videoId,
        authorName: safeAuthorName,
        authorRole: auth.isSuperAdmin ? "guru" : "pelajar",
        timestamp: "Baru sahaja",
        createdAt: Date.now(),
        category: safeCategory,
        question: cleanQuestion,
        likes: 0,
        replies: [],
      };

      if (adminClient) {
        const { error } = await adminClient.from("qa_questions").insert({
          id: newId,
          video_id: isValidResourceId(canonicalVideoId) ? canonicalVideoId : videoId,
          author_id: auth.user.id,
          author_name: safeAuthorName,
          author_role: newItem.authorRole,
          category: safeCategory,
          question: cleanQuestion,
          likes: 0,
          created_at: nowIso,
        });
        if (error) {
          console.error("Failed inserting qa_questions:", error.message);
          return NextResponse.json({ error: "Gagal menyimpan soalan." }, { status: 500 });
        }
      }

      const merged = mergeQuestionLists(
        getLocalBaselineForVideo(videoId),
        (await fetchRelationalQuestions(dbClient, videoId)) || [newItem]
      );
      return NextResponse.json({ success: true, item: newItem, questions: merged });
    }

    if (action === "add_reply") {
      const { questionId, text, authorName, aiSignature } = body;
      if (!isValidResourceId(questionId) || !text || typeof text !== "string" || !text.trim()) {
        return NextResponse.json({ error: "questionId dan teks balasan yang sah diperlukan." }, { status: 400 });
      }

      const cleanText = text.trim().slice(0, 3000);
      const isVerifiedAi = verifyAiReplySignature(questionId, cleanText, aiSignature);

      const quickCheck = checkQuickAbusive(cleanText);
      if (quickCheck.isAbusive && !auth.isSuperAdmin && !isVerifiedAi) {
        return NextResponse.json(
          { error: "Balasan mengandungi unsur yang tidak sopan.", isAbusive: true },
          { status: 400 }
        );
      }

      const nowIso = new Date().toISOString();
      const replyId = isVerifiedAi
        ? `reply-ai-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        : `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      const newReply: QAReply = isVerifiedAi
        ? {
            id: replyId,
            authorName: "Sir Halim",
            authorRole: "guru",
            isAi: true,
            isSuperadmin: false,
            isVerified: true,
            text: cleanText,
            timestamp: "Baru sahaja",
            createdAt: Date.now(),
            likes: 0,
          }
        : {
            id: replyId,
            authorName: auth.isSuperAdmin
              ? (typeof authorName === "string" && authorName.trim() ? authorName.trim().slice(0, 100) : "Abdul Halim Roslan")
              : verifiedDisplayName,
            authorRole: auth.isSuperAdmin ? "guru" : "pelajar",
            isAi: false,
            isSuperadmin: auth.isSuperAdmin,
            isVerified: auth.isSuperAdmin,
            text: cleanText,
            timestamp: "Baru sahaja",
            createdAt: Date.now(),
            likes: 0,
          };

      if (adminClient) {
        // Ensure parent question exists in qa_questions (supports replying to seeded baseline questions too)
        const { data: existingQ } = await adminClient
          .from("qa_questions")
          .select("id")
          .eq("id", questionId)
          .maybeSingle();

        if (!existingQ) {
          const baselineMatch = getLocalBaselineForVideo(videoId).find((q) => q.id === questionId);
          if (!baselineMatch) {
            return NextResponse.json({ error: "Soalan tidak ditemui." }, { status: 404 });
          }
          await adminClient.from("qa_questions").upsert({
            id: baselineMatch.id,
            video_id: isValidResourceId(canonicalVideoId) ? canonicalVideoId : videoId,
            author_name: baselineMatch.authorName.slice(0, 120),
            author_role: baselineMatch.authorRole,
            category: ALLOWED_CATEGORIES.has(baselineMatch.category) ? baselineMatch.category : "Konsep",
            question: baselineMatch.question.slice(0, 2500),
            likes: baselineMatch.likes || 0,
            created_at: new Date(baselineMatch.createdAt || Date.now()).toISOString(),
          });
        }

        const { error: repErr } = await adminClient.from("qa_replies").insert({
          id: replyId,
          question_id: questionId,
          author_id: isVerifiedAi ? null : auth.user.id,
          author_name: newReply.authorName,
          author_role: newReply.authorRole,
          is_ai: Boolean(newReply.isAi),
          is_superadmin: Boolean(newReply.isSuperadmin),
          is_verified: Boolean(newReply.isVerified),
          text: cleanText,
          likes: 0,
          created_at: nowIso,
        });
        if (repErr) {
          console.error("Failed inserting qa_replies:", repErr.message);
          return NextResponse.json({ error: "Gagal menyimpan balasan." }, { status: 500 });
        }
      }

      const merged = mergeQuestionLists(
        getLocalBaselineForVideo(videoId),
        (await fetchRelationalQuestions(dbClient, videoId)) || []
      );
      return NextResponse.json({ success: true, reply: newReply, questions: merged });
    }

    if (action === "like_question") {
      const { questionId } = body;
      if (!isValidResourceId(questionId)) {
        return NextResponse.json({ error: "questionId tidak sah." }, { status: 400 });
      }
      if (adminClient) {
        const { data: q } = await adminClient.from("qa_questions").select("likes").eq("id", questionId).maybeSingle();
        if (q) {
          await adminClient
            .from("qa_questions")
            .update({ likes: (Number(q.likes) || 0) + 1 })
            .eq("id", questionId);
        }
      }
      const merged = mergeQuestionLists(
        getLocalBaselineForVideo(videoId),
        (await fetchRelationalQuestions(dbClient, videoId)) || []
      );
      return NextResponse.json({ success: true, questions: merged });
    }

    if (action === "like_reply") {
      const { questionId, replyId } = body;
      if (!isValidResourceId(questionId) || !isValidResourceId(replyId)) {
        return NextResponse.json({ error: "Parameter suka tidak sah." }, { status: 400 });
      }
      if (adminClient) {
        const { data: r } = await adminClient
          .from("qa_replies")
          .select("likes")
          .eq("id", replyId)
          .eq("question_id", questionId)
          .maybeSingle();
        if (r) {
          await adminClient
            .from("qa_replies")
            .update({ likes: (Number(r.likes) || 0) + 1 })
            .eq("id", replyId);
        }
      }
      const merged = mergeQuestionLists(
        getLocalBaselineForVideo(videoId),
        (await fetchRelationalQuestions(dbClient, videoId)) || []
      );
      return NextResponse.json({ success: true, questions: merged });
    }

    if (action === "sync_local_items") {
      // Disabled for non-superadmins; relational DB is authoritative.
      const merged = mergeQuestionLists(
        getLocalBaselineForVideo(videoId),
        (await fetchRelationalQuestions(dbClient, videoId)) || []
      );
      return NextResponse.json({ success: true, questions: merged });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("Error in POST /api/qa:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

// DELETE: Strictly Verified SuperAdmin ONLY (+ AAL2 if MFA enrolled) + Immutable Audit Log
export async function DELETE(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
    }
    if (auth.mfaRequired) {
      return NextResponse.json({ error: "Pengesahan 2FA (AAL2) diperlukan.", code: "MFA_REQUIRED" }, { status: 403 });
    }
    if (!auth.isSuperAdmin) {
      return NextResponse.json(
        { error: "Akses ditolak: Hanya Superadmin yang disahkan dibenarkan memadam komen." },
        { status: 403 }
      );
    }

    const { videoId, questionId, replyId } = await req.json();
    if (!isValidResourceId(videoId) || !isValidResourceId(questionId)) {
      return NextResponse.json({ error: "videoId dan questionId yang sah diperlukan." }, { status: 400 });
    }
    if (replyId !== undefined && replyId !== null && !isValidResourceId(replyId)) {
      return NextResponse.json({ error: "replyId tidak sah." }, { status: 400 });
    }

    const adminClient = getSupabaseAdminClient();
    const dbClient = adminClient || createUserSupabaseClient(auth.token);

    if (adminClient) {
      if (replyId) {
        await adminClient.from("qa_replies").delete().eq("id", replyId).eq("question_id", questionId);
        await recordSecurityAuditLog({
          actorId: auth.user.id,
          actorEmail: auth.email,
          action: "qa_reply_deleted",
          targetType: "qa_replies",
          targetId: replyId,
          metadata: { videoId, questionId },
        });
      } else {
        await adminClient.from("qa_questions").delete().eq("id", questionId);
        await recordSecurityAuditLog({
          actorId: auth.user.id,
          actorEmail: auth.email,
          action: "qa_question_deleted",
          targetType: "qa_questions",
          targetId: questionId,
          metadata: { videoId },
        });
      }
    }

    const merged = mergeQuestionLists(
      getLocalBaselineForVideo(videoId),
      (await fetchRelationalQuestions(dbClient, videoId)) || []
    );
    return NextResponse.json({ success: true, questions: merged });
  } catch (err) {
    console.error("Error in DELETE /api/qa:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
