"use client";

import { supabase, isSupabaseConfigured } from "@/lib/supabase";

/**
 * Authenticated fetch wrapper that attaches the active Supabase access token
 * so internal API routes can cryptographically verify the caller on the server.
 */
export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);

  if (isSupabaseConfigured) {
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (accessToken) {
        headers.set("Authorization", `Bearer ${accessToken}`);
      }
    } catch {
      // Proceed without token; server will reject protected endpoints with 401.
    }
  }

  return fetch(input, {
    ...init,
    headers,
  });
}
