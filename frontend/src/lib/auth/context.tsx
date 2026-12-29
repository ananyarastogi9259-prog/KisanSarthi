// ============================================================
// frontend/src/lib/auth/context.tsx
// Supabase Authentication Context for KisanSarthi
// ============================================================
// Replaces previous mock local JSON authentication with real
// Supabase Auth while preserving the existing useAuth() interface.
// - Supports email/password login and registration
// - Listens to onAuthStateChange for seamless session lifecycle
// - Provides current user identity and loading state
// - Ensures Bearer tokens can be retrieved for backend API requests
// ============================================================

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { User as SupabaseUser } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

export interface AuthUser {
  id: string;
  name: string;
  email: string;
}

export type AuthActionResult =
  | { ok: true; user: AuthUser; confirmationRequired?: boolean }
  | {
      ok: false;
      code:
        | "email_taken"
        | "invalid_credentials"
        | "invalid_input"
        | "network_error"
        | "email_not_confirmed"
        | "confirmation_required";
      message?: string;
    };

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<AuthActionResult>;
  register: (name: string, email: string, password: string) => Promise<AuthActionResult>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Normalizes a Supabase User object into our application AuthUser shape
 */
function mapSupabaseUser(user: SupabaseUser | null): AuthUser | null {
  if (!user) return null;
  const meta = user.user_metadata as Record<string, unknown> | undefined;
  const fullName = typeof meta?.['full_name'] === "string" ? meta['full_name'].trim() : "";
  const metaName = typeof meta?.['name'] === "string" ? meta['name'].trim() : "";
  const name = fullName || metaName || user.email?.split("@")[0] || "Farmer";

  return {
    id: user.id,
    email: user.email || "",
    name,
  };
}

function resolveBackendApiUrl(): string {
  const rawUrl =
    (import.meta.env.VITE_API_URL as string | undefined) ||
    "https://kisan-sarthi-ananyarastogi9259-progs-projects.vercel.app/api";
  return rawUrl
    .replace(/kisan-sarthi-[a-z0-9]+-ananyarastogi/i, "kisan-sarthi-ananyarastogi")
    .replace(/\/+$/, "");
}

function isNetworkOrPausedMsg(msg: string): boolean {
  const lower = (msg || "").toLowerCase();
  return (
    lower.includes("fetch failed") ||
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("enotfound") ||
    lower.includes("timed out") ||
    lower.includes("aborted")
  );
}

const DB_UNREACHABLE_UI_MSG =
  "Unable to reach the authentication database. If using Supabase Free Tier, the project may be paused due to inactivity — please resume it in your Supabase Dashboard and try again.";

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (error || !data?.session?.user) {
        setUser(null);
      } else {
        setUser(mapSupabaseUser(data.session.user));
      }
    } catch (err) {
      console.error("Failed to restore session:", err);
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Initial session restoration
    void refresh();

    // Listen to live auth changes (login, logout, token refresh)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) {
        setUser(mapSupabaseUser(session.user));
      } else {
        setUser(null);
      }
      setLoading(false);
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [refresh]);

  const login = useCallback(
    async (email: string, password: string): Promise<AuthActionResult> => {
      try {
        let { data, error } = await supabase.auth.signInWithPassword({
          email: email.trim(),
          password,
        });

        // If email is not confirmed, auto-confirm via backend and retry sign in
        const msg = (error?.message || "").toLowerCase();
        const errCode = (error as { code?: string })?.code || "";
        if (errCode === "email_not_confirmed" || msg.includes("email not confirmed")) {
          const apiUrl = resolveBackendApiUrl();
          await fetchWithTimeout(`${apiUrl}/auth/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: email.trim() }),
          }).catch(() => null);

          // Retry sign in after auto-confirmation
          const retry = await supabase.auth.signInWithPassword({
            email: email.trim(),
            password,
          });
          data = retry.data;
          error = retry.error;
        }

        if (error || !data?.user) {
          if (error && isNetworkOrPausedMsg(error.message || "")) {
            return { ok: false, code: "network_error", message: DB_UNREACHABLE_UI_MSG };
          }
          return { ok: false, code: "invalid_credentials" };
        }

        const authUser = mapSupabaseUser(data.user)!;
        setUser(authUser);
        return { ok: true, user: authUser };
      } catch {
        return { ok: false, code: "network_error" };
      }
    },
    []
  );

  const register = useCallback(
    async (name: string, email: string, password: string): Promise<AuthActionResult> => {
      try {
        const apiUrl = resolveBackendApiUrl();
        const cleanEmail = email.trim();
        const cleanName = name.trim();

        // 1. Register & auto-confirm via backend API (bypasses Supabase email rate limits)
        let backendSucceeded = false;
        let backendSession: { access_token: string; refresh_token: string } | null = null;
        let serverErrorMsg = "";
        let statusCode = 0;
        try {
          const res = await fetchWithTimeout(
            `${apiUrl}/auth/register`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ name: cleanName, email: cleanEmail, password }),
            },
            15000
          );
          statusCode = res.status;
          const json = await res.json().catch(() => null);
          if (res.ok && json?.success) {
            backendSucceeded = true;
            if (json?.data?.session?.access_token && json?.data?.session?.refresh_token) {
              backendSession = json.data.session;
            }
          } else if (json?.message) {
            serverErrorMsg = json.message;
          }
        } catch (e) {
          console.warn("Backend register API unreachable, attempting direct Supabase signup:", e);
        }

        // Only surface user-facing validation errors (like invalid password or name)
        // If it was a backend server configuration or network error, fall back to direct Supabase signup
        const isServerConfigError =
          statusCode >= 500 ||
          serverErrorMsg.toLowerCase().includes("service role") ||
          serverErrorMsg.toLowerCase().includes("not configured") ||
          serverErrorMsg.toLowerCase().includes("supabase client") ||
          serverErrorMsg.toLowerCase().includes("internal server error") ||
          isNetworkOrPausedMsg(serverErrorMsg);

        if (!backendSucceeded && serverErrorMsg && !isServerConfigError) {
          return { ok: false, code: "invalid_input", message: serverErrorMsg };
        }

        // If backend could not register, perform direct Supabase registration as fallback
        if (!backendSucceeded) {
          const { error: signUpError } = await supabase.auth.signUp({
            email: cleanEmail,
            password,
            options: { data: { full_name: cleanName } },
          });
          if (signUpError) {
            const msg = (signUpError.message || "").toLowerCase();
            if (isNetworkOrPausedMsg(msg)) {
              return { ok: false, code: "network_error", message: DB_UNREACHABLE_UI_MSG };
            }
            if (msg.includes("already registered") || msg.includes("user already exists")) {
              return { ok: false, code: "email_taken", message: "This email address is already registered. Please log in." };
            }
            return { ok: false, code: "invalid_input", message: signUpError.message };
          }
        }

        // 2. Apply backend-returned session immediately (avoids extra sign-in roundtrip) or sign in
        let signInData: Awaited<ReturnType<typeof supabase.auth.signInWithPassword>>["data"] = { user: null, session: null };
        if (backendSession) {
          const setRes = await supabase.auth.setSession(backendSession);
          signInData = setRes.data;
        }
        if (!signInData?.user || !signInData?.session) {
          const res1 = await supabase.auth.signInWithPassword({ email: cleanEmail, password });
          signInData = res1.data;
        }

        // If sign-in failed right after backend confirmed the account, retry once after a short delay
        if (backendSucceeded && (!signInData?.user || !signInData?.session)) {
          await new Promise((r) => setTimeout(r, 400));
          const res2 = await supabase.auth.signInWithPassword({ email: cleanEmail, password });
          signInData = res2.data;
        }

        if (signInData?.user && signInData?.session) {
          const authUser = mapSupabaseUser(signInData.user)!;
          setUser(authUser);
          return { ok: true, user: authUser };
        }

        // If account was created, guide user to login
        return {
          ok: false,
          code: "confirmation_required",
          message: "Account created successfully! Please click Login to sign in with your email and password.",
        };
      } catch (err) {
        console.error("Register exception:", err);
        return { ok: false, code: "network_error" };
      }
    },
    []
  );

  const logout = useCallback(async () => {
    try {
      await supabase.auth.signOut();
    } catch (err) {
      console.error("Sign out error:", err);
    } finally {
      setUser(null);
    }
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, login, register, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
