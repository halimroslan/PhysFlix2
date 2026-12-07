import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkQuickAbusive } from "@/utils/moderation";
import { isSupabaseConfigured } from "@/lib/supabase";
import defaultQaStore from "@/data/qa_store.json";
import { getUnifiedVideoIds } from "@/utils/videoResolution";
import {
  checkRateLimit,
  createUserSupabaseClient,
  escapeLikePattern,
  getSupabaseAdminClient,
  getVerifiedRequestAuth,
  isValidResourceId,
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

// In-memory cache
let qaStoreCache: Record<string, QAItem[]> | null = null;

// Strip personal email addresses from public Q&A responses while preserving verified superadmin badges.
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

function mergeStores(
  primary: Record<string, QAItem[]>,
  secondary: Record<string, QAItem[]>
): Record<string, QAItem[]> {
  const merged: Record<string, QAItem[]> = { ...secondary, ...primary };
  for (const [vid, items] of Object.entries(secondary)) {
    if (primary[vid]) {
      const primaryQuestionIds = new Set(primary[vid].map((q) => q.id));
      const missingQuestions = items.filter((q) => !primaryQuestionIds.has(q.id));

      const updatedPrimary = primary[vid].map((pq) => {
        const secQ = items.find((sq) => sq.id === pq.id);
        if (secQ && Array.isArray(secQ.replies)) {
          const existingReplyIds = new Set(pq.replies.map((r) => r.id));
          const missingReplies = secQ.replies.filter((r) => !existingReplyIds.has(r.id));
          if (missingReplies.length > 0) {
            return { ...pq, replies: [...pq.replies, ...missingReplies] };
          }
        }
        return pq;
      });

      merged[vid] = [...updatedPrimary, ...missingQuestions];
    } else {
      merged[vid] = items;
    }
  }
  return merged;
}

function parseSupabaseQaRows(rows: Array<{ id: string }>, normalizeVideoId?: string): QAItem[] {
  const items: QAItem[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    try {
      const parts = row.id.split(":");
      if (parts.length >= 4) {
        const firstColon = row.id.indexOf(":");
        const secondColon = row.id.indexOf(":", firstColon + 1);
        const thirdColon = row.id.indexOf(":", secondColon + 1);
        if (thirdColon !== -1) {
          const jsonStr = row.id.substring(thirdColon + 1);
          const parsed = JSON.parse(jsonStr) as QAItem;
          if (parsed && parsed.id && !seenIds.has(parsed.id)) {
            seenIds.add(parsed.id);
            if (normalizeVideoId) {
              parsed.videoId = normalizeVideoId;
            }
            items.push(sanitizeQAItemForClient(parsed));
          }
        }
      }
    } catch (err) {
      console.warn("Error parsing Supabase QA row:", err);
    }
  }

  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}

async function fetchSupabaseQuestions(dbClient: SupabaseClient, videoId: string): Promise<QAItem[]> {
  if (!isSupabaseConfigured) return [];
  try {
    const vids = getUnifiedVideoIds(videoId).filter((v) => isValidResourceId(v));
    const allRows: Array<{ id: string }> = [];

    for (const v of vids) {
      // Prefer hardened RPC when migration 202612080001 is active
      const rpcRes = await dbClient.rpc("list_qa_video_rows", { p_video_id: v });
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        allRows.push(...(rpcRes.data as Array<{ id: string }>));
        continue;
      }

      // Graceful fallback for pre-migration production schema or service_role client
      const escaped = escapeLikePattern(v);
      const { data, error } = await dbClient
        .from("video_stats")
        .select("id")
        .like("id", `qa_q:${escaped}:%`);

      if (!error && data) {
        allRows.push(...(data as Array<{ id: string }>));
      }
    }

    return parseSupabaseQaRows(allRows, videoId);
  } catch (err) {
    console.warn("Supabase fetch exception:", err);
    return [];
  }
}

async function fetchAllSupabaseQuestions(dbClient: SupabaseClient): Promise<QAItem[]> {
  if (!isSupabaseConfigured) return [];
  try {
    const rpcRes = await dbClient.rpc("list_qa_video_rows", { p_video_id: null });
    if (!rpcRes.error && Array.isArray(rpcRes.data)) {
      return parseSupabaseQaRows(rpcRes.data as Array<{ id: string }>);
    }

    const { data, error } = await dbClient
      .from("video_stats")
      .select("id")
      .like("id", "qa_q:%");

    if (error || !data) {
      console.warn("Supabase fetch all warning:", error?.message);
      return [];
    }

    return parseSupabaseQaRows(data as Array<{ id: string }>);
  } catch (err) {
    console.warn("Supabase fetch all exception:", err);
    return [];
  }
}

async function persistQuestionToSupabase(dbClient: SupabaseClient, videoId: string, item: QAItem): Promise<void> {
  if (!isSupabaseConfigured) return;
  if (!isValidResourceId(item.id)) return;

  try {
    const unifiedIds = getUnifiedVideoIds(videoId).filter((v) => isValidResourceId(v));
    const cleanItem = sanitizeQAItemForClient(item);

    for (const vid of unifiedIds) {
      const targetItem = { ...cleanItem, videoId: vid };

      // Prefer hardened RPC when migration 202612080001 is active
      const rpcRes = await dbClient.rpc("upsert_qa_video_row", {
        p_video_id: vid,
        p_question_id: cleanItem.id,
        p_payload: targetItem,
        p_likes: cleanItem.likes || 0,
      });
      if (!rpcRes.error) continue;

      // Fallback for service_role or pre-migration schema (with escaped LIKE wildcards)
      const escapedVid = escapeLikePattern(vid);
      const escapedQid = escapeLikePattern(cleanItem.id);
      await dbClient
        .from("video_stats")
        .delete()
        .like("id", `qa_q:${escapedVid}:${escapedQid}:%`);

      const rowId = `qa_q:${vid}:${cleanItem.id}:` + JSON.stringify(targetItem);
      await dbClient.from("video_stats").upsert({
        id: rowId,
        likes: cleanItem.likes || 0,
        views: 0,
        updated_at: new Date().toISOString(),
      });
    }
  } catch (err) {
    console.warn("Failed to persist question to Supabase:", err);
  }
}

async function deleteQuestionFromSupabase(dbClient: SupabaseClient, videoId: string, questionId: string): Promise<void> {
  if (!isSupabaseConfigured) return;
  if (!isValidResourceId(questionId)) return;

  try {
    const unifiedIds = getUnifiedVideoIds(videoId).filter((v) => isValidResourceId(v));
    for (const vid of unifiedIds) {
      // Prefer hardened RPC when migration 202612080001 is active
      const rpcRes = await dbClient.rpc("delete_qa_video_row", {
        p_video_id: vid,
        p_question_id: questionId,
      });
      if (!rpcRes.error) continue;

      // Fallback for service_role or pre-migration schema (strictly escaped LIKE wildcards)
      const escapedVid = escapeLikePattern(vid);
      const escapedQid = escapeLikePattern(questionId);
      await dbClient
        .from("video_stats")
        .delete()
        .like("id", `qa_q:${escapedVid}:${escapedQid}:%`);
    }
  } catch (err) {
    console.warn("Failed to delete question from Supabase:", err);
  }
}

function loadStore(): Record<string, QAItem[]> {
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
      primaryStore = mergeStores(primaryStore, diskStore);
    }
  } catch (err) {
    console.warn("Failed to read qa_store.json, using bundled store:", err);
  }

  qaStoreCache = primaryStore;
  return qaStoreCache;
}

function saveStore(store: Record<string, QAItem[]>) {
  qaStoreCache = store;
  try {
    const dir = path.dirname(STORE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), "utf-8");
  } catch {
    // Expected in read-only serverless runtimes (Vercel)
  }
}

function getDbClientForRequest(token: string): SupabaseClient {
  return getSupabaseAdminClient() || createUserSupabaseClient(token);
}

// GET: Fetch questions for a video (authenticated) or all questions (verified superadmin only)
export async function GET(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const videoId = searchParams.get("videoId");
    const isAll = searchParams.get("all") === "true";
    const dbClient = getDbClientForRequest(auth.token);

    if (isAll) {
      if (!auth.isSuperAdmin) {
        return NextResponse.json(
          { error: "Akses ditolak: Hanya Superadmin dibenarkan memuatkan semua soalan." },
          { status: 403 }
        );
      }

      const store = loadStore();
      const localAll: QAItem[] = [];
      const seenLocal = new Set<string>();

      for (const items of Object.values(store)) {
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (
            item.id &&
            !seenLocal.has(item.id) &&
            !item.id.startsWith("qa-gen-") &&
            !item.id.startsWith("qa-1-") &&
            !item.id.startsWith("qa-2-") &&
            !item.id.startsWith("qa-3-") &&
            !item.id.startsWith("qa-4-") &&
            !item.id.startsWith("qa-5-") &&
            !checkQuickAbusive(item.question).isAbusive
          ) {
            seenLocal.add(item.id);
            localAll.push(sanitizeQAItemForClient(item));
          }
        }
      }

      const cloudAll = await fetchAllSupabaseQuestions(dbClient);
      const mergedMap = new Map<string, QAItem>();
      for (const q of localAll) mergedMap.set(q.id, q);
      for (const cq of cloudAll) {
        const existing = mergedMap.get(cq.id);
        if (existing) {
          const replyMap = new Map<string, QAReply>();
          (existing.replies || []).forEach((r) => replyMap.set(r.id, r));
          (cq.replies || []).forEach((r) => replyMap.set(r.id, r));
          mergedMap.set(cq.id, {
            ...existing,
            ...cq,
            replies: Array.from(replyMap.values()),
          });
        } else {
          mergedMap.set(cq.id, cq);
        }
      }

      const allQuestions = Array.from(mergedMap.values()).map(sanitizeQAItemForClient);
      allQuestions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      return NextResponse.json({ questions: allQuestions, total: allQuestions.length });
    }

    if (!isValidResourceId(videoId)) {
      return NextResponse.json({ error: "videoId yang sah diperlukan." }, { status: 400 });
    }

    const store = loadStore();
    const unifiedIds = getUnifiedVideoIds(videoId);
    const rawLocal: QAItem[] = [];
    for (const vid of unifiedIds) {
      if (Array.isArray(store[vid])) {
        rawLocal.push(...store[vid]);
      }
    }

    const seenLocalIds = new Set<string>();
    const localBaseline = rawLocal
      .filter((item) => {
        if (!item.id || seenLocalIds.has(item.id)) return false;
        seenLocalIds.add(item.id);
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

    const cloudQuestions = await fetchSupabaseQuestions(dbClient, videoId);
    const mergedMap = new Map<string, QAItem>();
    for (const q of localBaseline) mergedMap.set(q.id, q);
    for (const cq of cloudQuestions) {
      const existing = mergedMap.get(cq.id);
      if (existing) {
        const replyMap = new Map<string, QAReply>();
        (existing.replies || []).forEach((r) => replyMap.set(r.id, r));
        (cq.replies || []).forEach((r) => replyMap.set(r.id, r));
        mergedMap.set(cq.id, {
          ...existing,
          ...cq,
          replies: Array.from(replyMap.values()),
        });
      } else {
        mergedMap.set(cq.id, cq);
      }
    }

    const cleanItems = Array.from(mergedMap.values()).map(sanitizeQAItemForClient);
    cleanItems.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    for (const vid of unifiedIds) {
      store[vid] = cleanItems;
    }

    return NextResponse.json({ questions: cleanItems });
  } catch (err) {
    console.error("Error in GET /api/qa:", err);
    return NextResponse.json({ questions: [] }, { status: 200 });
  }
}

// POST: Add question, add reply, like, or sanitized local sync (strictly authenticated)
export async function POST(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
    }

    const limit = checkRateLimit(`qa-post:${auth.user.id}`, 40, 10 * 60 * 1000);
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

    const dbClient = getDbClientForRequest(auth.token);
    const store = loadStore();
    const unifiedIds = getUnifiedVideoIds(videoId);
    for (const vid of unifiedIds) {
      if (!store[vid]) store[vid] = [];
    }

    const verifiedDisplayName =
      String(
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
          {
            error: "Komen mengandungi unsur yang tidak sopan atau tidak relevan.",
            isAbusive: true,
          },
          { status: 400 }
        );
      }

      const safeCategory: QAItem["category"] = ALLOWED_CATEGORIES.has(category)
        ? category
        : "Konsep";
      const safeAuthorName =
        typeof authorName === "string" && authorName.trim()
          ? authorName.trim().slice(0, 100)
          : verifiedDisplayName;

      const newItem: QAItem = {
        id: `qa-real-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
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

      for (const vid of unifiedIds) {
        if (!store[vid]) store[vid] = [];
        store[vid].unshift({ ...newItem, videoId: vid });
      }
      saveStore(store);

      await persistQuestionToSupabase(dbClient, videoId, newItem);

      return NextResponse.json({
        success: true,
        item: sanitizeQAItemForClient(newItem),
        questions: (store[videoId] || []).map(sanitizeQAItemForClient),
      });
    }

    if (action === "add_reply") {
      const { questionId, text, authorName, aiSignature } = body;
      if (!isValidResourceId(questionId) || !text || typeof text !== "string" || !text.trim()) {
        return NextResponse.json({ error: "questionId dan teks balasan yang sah diperlukan." }, { status: 400 });
      }

      const cleanText = text.trim().slice(0, 3000);

      // AI reply status is ONLY granted when cryptographically signed by /api/ai-answer!
      const isVerifiedAi = verifyAiReplySignature(questionId, cleanText, aiSignature);

      // Profanity filter can ONLY be bypassed by verified SuperAdmin or verified server-signed AI reply.
      const quickCheck = checkQuickAbusive(cleanText);
      if (quickCheck.isAbusive && !auth.isSuperAdmin && !isVerifiedAi) {
        return NextResponse.json(
          {
            error: "Balasan mengandungi unsur yang tidak sopan.",
            isAbusive: true,
          },
          { status: 400 }
        );
      }

      // Derive role and verification badges strictly from verified server auth / AI signature.
      const newReply: QAReply = isVerifiedAi
        ? {
            id: `reply-ai-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
            id: `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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

      let targetQuestion: QAItem | null = null;
      let hostKey: string = videoId;

      for (const vid of unifiedIds) {
        if (store[vid]) {
          const found = store[vid].find((q) => q.id === questionId);
          if (found) {
            targetQuestion = found;
            hostKey = vid;
            break;
          }
        }
      }

      if (!targetQuestion) {
        for (const [vid, list] of Object.entries(store)) {
          if (Array.isArray(list)) {
            const found = list.find((q) => q.id === questionId);
            if (found) {
              targetQuestion = found;
              hostKey = vid;
              break;
            }
          }
        }
      }

      if (!targetQuestion && isSupabaseConfigured) {
        const cloudItems = await fetchSupabaseQuestions(dbClient, videoId);
        const found = cloudItems.find((q) => q.id === questionId);
        if (found) {
          targetQuestion = found;
          hostKey = found.videoId || videoId;
        }
      }

      if (!targetQuestion) {
        return NextResponse.json({ error: "Soalan tidak ditemui." }, { status: 404 });
      }

      const updatedQuestion: QAItem = {
        ...targetQuestion,
        replies: [...(targetQuestion.replies || []), newReply],
      };

      for (const vid of unifiedIds) {
        if (!store[vid]) store[vid] = [];
        const idx = store[vid].findIndex((q) => q.id === questionId);
        if (idx !== -1) {
          store[vid][idx] = { ...updatedQuestion, videoId: vid };
        } else {
          store[vid].unshift({ ...updatedQuestion, videoId: vid });
        }
      }
      if (hostKey && !unifiedIds.includes(hostKey)) {
        if (!store[hostKey]) store[hostKey] = [];
        const idx = store[hostKey].findIndex((q) => q.id === questionId);
        if (idx !== -1) store[hostKey][idx] = { ...updatedQuestion, videoId: hostKey };
      }

      saveStore(store);
      await persistQuestionToSupabase(dbClient, videoId, updatedQuestion);

      return NextResponse.json({
        success: true,
        reply: sanitizeReplyForClient(newReply),
        questions: (store[videoId] || []).map(sanitizeQAItemForClient),
      });
    }

    if (action === "like_question") {
      const { questionId } = body;
      if (!isValidResourceId(questionId)) {
        return NextResponse.json({ error: "questionId tidak sah." }, { status: 400 });
      }

      let targetQuestion: QAItem | null = null;
      for (const vid of unifiedIds) {
        if (store[vid]) {
          const found = store[vid].find((q) => q.id === questionId);
          if (found) {
            targetQuestion = found;
            break;
          }
        }
      }

      if (!targetQuestion && isSupabaseConfigured) {
        const cloudItems = await fetchSupabaseQuestions(dbClient, videoId);
        targetQuestion = cloudItems.find((q) => q.id === questionId) || null;
      }

      if (targetQuestion) {
        const updatedQuestion: QAItem = { ...targetQuestion, likes: (targetQuestion.likes || 0) + 1 };
        for (const vid of unifiedIds) {
          if (store[vid]) {
            store[vid] = store[vid].map((q) => (q.id === questionId ? { ...updatedQuestion, videoId: vid } : q));
          }
        }
        saveStore(store);
        await persistQuestionToSupabase(dbClient, videoId, updatedQuestion);
      }

      return NextResponse.json({
        success: true,
        questions: (store[videoId] || []).map(sanitizeQAItemForClient),
      });
    }

    if (action === "like_reply") {
      const { questionId, replyId } = body;
      if (!isValidResourceId(questionId) || !isValidResourceId(replyId)) {
        return NextResponse.json({ error: "Parameter suka tidak sah." }, { status: 400 });
      }

      let targetQuestion: QAItem | null = null;
      for (const vid of unifiedIds) {
        if (store[vid]) {
          const found = store[vid].find((q) => q.id === questionId);
          if (found) {
            targetQuestion = found;
            break;
          }
        }
      }

      if (!targetQuestion && isSupabaseConfigured) {
        const cloudItems = await fetchSupabaseQuestions(dbClient, videoId);
        targetQuestion = cloudItems.find((q) => q.id === questionId) || null;
      }

      if (targetQuestion) {
        const updatedQuestion: QAItem = {
          ...targetQuestion,
          replies: (targetQuestion.replies || []).map((r) =>
            r.id === replyId ? { ...r, likes: (r.likes || 0) + 1 } : r
          ),
        };
        for (const vid of unifiedIds) {
          if (store[vid]) {
            store[vid] = store[vid].map((q) => (q.id === questionId ? { ...updatedQuestion, videoId: vid } : q));
          }
        }
        saveStore(store);
        await persistQuestionToSupabase(dbClient, videoId, updatedQuestion);
      }

      return NextResponse.json({
        success: true,
        questions: (store[videoId] || []).map(sanitizeQAItemForClient),
      });
    }

    if (action === "sync_local_items") {
      // Restricted strictly to verified SuperAdmins to prevent unmoderated/forged bulk injection from localStorage.
      if (!auth.isSuperAdmin) {
        return NextResponse.json({
          success: true,
          questions: (store[videoId] || []).map(sanitizeQAItemForClient),
        });
      }

      const { items } = body;
      if (Array.isArray(items) && items.length > 0 && items.length <= 50) {
        for (const vid of unifiedIds) {
          if (!store[vid]) store[vid] = [];
          const existingIds = new Set(store[vid].map((q) => q.id));
          let changed = false;

          for (const localQ of items) {
            if (!localQ || !isValidResourceId(localQ.id) || typeof localQ.question !== "string") continue;
            const sanitized = sanitizeQAItemForClient(localQ as QAItem);
            if (!existingIds.has(sanitized.id)) {
              store[vid].unshift({ ...sanitized, videoId: vid });
              existingIds.add(sanitized.id);
              changed = true;
              await persistQuestionToSupabase(dbClient, vid, sanitized);
            }
          }
          if (changed) {
            saveStore(store);
          }
        }
      }
      return NextResponse.json({
        success: true,
        questions: (store[videoId] || []).map(sanitizeQAItemForClient),
      });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("Error in POST /api/qa:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

// DELETE: Strictly Verified SuperAdmin ONLY (never trusts userEmail from request body)
export async function DELETE(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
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

    const dbClient = getDbClientForRequest(auth.token);
    const store = loadStore();
    const unifiedIds = getUnifiedVideoIds(videoId);

    if (replyId) {
      for (const vid of unifiedIds) {
        if (store[vid]) {
          let targetQ: QAItem | null = null;
          store[vid] = store[vid].map((q) => {
            if (q.id === questionId) {
              const updated = {
                ...q,
                replies: q.replies.filter((r) => r.id !== replyId),
              };
              targetQ = updated;
              return updated;
            }
            return q;
          });
          if (targetQ) {
            await persistQuestionToSupabase(dbClient, vid, targetQ);
          }
        }
      }
    } else {
      for (const vid of unifiedIds) {
        if (store[vid]) {
          store[vid] = store[vid].filter((q) => q.id !== questionId);
        }
        await deleteQuestionFromSupabase(dbClient, vid, questionId);
      }
    }

    saveStore(store);
    return NextResponse.json({
      success: true,
      questions: (store[videoId] || []).map(sanitizeQAItemForClient),
    });
  } catch (err) {
    console.error("Error in DELETE /api/qa:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
