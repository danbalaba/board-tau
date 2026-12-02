import { getToken } from "next-auth/jwt";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  strictLimiter,
  aiLimiter,
  publicLimiter,
  standardLimiter,
  adminLimiter,
  kycLimiter,
} from "@/lib/rate-limit";
import {
  createRestrictionToken,
  verifyRestrictionToken,
  isValidRestrictionEmail,
} from "@/lib/security-tokens";

function getClientIp(request: NextRequest): string {
  const directIp = (request as any).ip;
  if (typeof directIp === "string" && directIp.trim()) return directIp.trim();

  const realIp = request.headers.get("x-real-ip");
  if (realIp && realIp.trim()) return realIp.trim();

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    // Take rightmost proxy-appended IP to prevent spoofed left-side XFF bypasses
    const parts = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }

  return "127.0.0.1";
}

function hasSessionCookie(request: NextRequest): boolean {
  return Boolean(
    request.cookies.get("next-auth.session-token")?.value ||
      request.cookies.get("__Secure-next-auth.session-token")?.value
  );
}

export async function middleware(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;

  // --- CUSTOM AUTH ERROR REDIRECTS ---
  if (pathname.startsWith("/api/auth/error")) {
    const errorParam = searchParams.get("error");
    if (errorParam?.startsWith("AccountLocked")) {
      const parts = errorParam.split(":");
      const rawEmail = parts.length > 1 ? parts.slice(1).join(":").trim() : "";
      const url = new URL("/auth/locked", request.url);
      url.searchParams.set("secure", "1");
      if (isValidRestrictionEmail(rawEmail)) {
        url.searchParams.set("email", rawEmail.toLowerCase());
      }
      return NextResponse.redirect(url);
    }
    if (errorParam?.startsWith("AccountSuspended")) {
      const parts = errorParam.split(":");
      const rawEmail = parts.length > 1 ? parts.slice(1).join(":").trim() : "";
      if (!isValidRestrictionEmail(rawEmail)) {
        return NextResponse.redirect(new URL("/", request.url));
      }
      const restrictionToken = createRestrictionToken(rawEmail, "suspended");
      const url = new URL("/auth/suspended", request.url);
      url.searchParams.set("token", restrictionToken);
      return NextResponse.redirect(url);
    }
    if (errorParam?.startsWith("AccountBanned")) {
      const parts = errorParam.split(":");
      const rawEmail = parts.length > 1 ? parts.slice(1).join(":").trim() : "";
      if (!isValidRestrictionEmail(rawEmail)) {
        return NextResponse.redirect(new URL("/", request.url));
      }
      const restrictionToken = createRestrictionToken(rawEmail, "banned");
      const url = new URL("/auth/banned", request.url);
      url.searchParams.set("token", restrictionToken);
      return NextResponse.redirect(url);
    }
  }

  // Protect auth error pages from direct unauthorized access
  if (pathname === "/auth/locked") {
    if (searchParams.get("secure") !== "1") {
      return NextResponse.redirect(new URL("/", request.url));
    }
    return NextResponse.next();
  }

  const authRestrictionPages = ["/auth/suspended", "/auth/banned"];
  if (authRestrictionPages.includes(pathname)) {
    const restrictionToken = searchParams.get("token");
    const expectedReason = pathname === "/auth/banned" ? "banned" : "suspended";
    const payload = verifyRestrictionToken(restrictionToken, expectedReason);
    if (!payload) {
      return NextResponse.redirect(new URL("/", request.url));
    }
    return NextResponse.next();
  }

  // Only decode JWT once when a session cookie actually exists
  let token: Awaited<ReturnType<typeof getToken>> | null = null;
  if (hasSessionCookie(request)) {
    token = await getToken({
      req: request,
      secret: process.env.NEXTAUTH_SECRET,
    });
  }

  // --- PUBLIC QR VERIFICATION RATE LIMITING ---
  if (pathname.startsWith("/verify")) {
    const isRateLimitDisabled =
      process.env.NODE_ENV !== "production" && process.env.ENABLE_RATE_LIMIT === "false";
    if (!isRateLimitDisabled) {
      try {
        const ip = getClientIp(request);
        const { success } = await publicLimiter.limit(`verify_${ip}`);
        if (!success) {
          return NextResponse.redirect(new URL("/blocked", request.url));
        }
      } catch (error) {
        console.warn("[RateLimiter] Fail-open on /verify:", error);
      }
    }
    return NextResponse.next();
  }

  // --- API RATE LIMITING ---
  // Note: /api/auth/callback/credentials is explicitly RATE-LIMITED to block credential brute-force.
  // Only OAuth provider callbacks, session reads, webhooks, health checks, pusher auth, edgestore,
  // and read-only CDN-cached public discovery GET endpoints skip middleware Redis roundtrips.
  const isOAuthCallback =
    pathname.startsWith("/api/auth/callback") &&
    !pathname.startsWith("/api/auth/callback/credentials");

  const isPublicCdnRead =
    request.method === "GET" &&
    (pathname === "/api/listings" ||
      pathname.startsWith("/api/property-types") ||
      pathname.startsWith("/api/room-types") ||
      pathname.startsWith("/api/colleges") ||
      pathname.startsWith("/api/attributes") ||
      pathname.startsWith("/api/routing"));

  const isExcludedFromLimit =
    pathname.startsWith("/api/auth/session") ||
    pathname.startsWith("/api/auth/csrf") ||
    pathname.startsWith("/api/auth/providers") ||
    isOAuthCallback ||
    pathname.startsWith("/api/auth/error") ||
    pathname.startsWith("/api/webhooks") ||
    pathname.startsWith("/api/health") ||
    pathname.startsWith("/api/pusher") ||
    pathname.startsWith("/api/edgestore") ||
    isPublicCdnRead ||
    pathname === "/blocked";

  // Allow disabling rate limits ONLY outside production (never via forged request headers)
  const isRateLimitDisabled =
    process.env.NODE_ENV !== "production" && process.env.ENABLE_RATE_LIMIT === "false";

  if (pathname.startsWith("/api") && !isExcludedFromLimit && !isRateLimitDisabled) {
    const ip = getClientIp(request);
    const identifier = token?.id ? `usr_${token.id}` : `ip_${ip}`;

    let limiter = standardLimiter;

    if (
      pathname.startsWith("/api/auth") ||
      pathname.startsWith("/api/payments") ||
      pathname.startsWith("/api/host-applications")
    ) {
      limiter = strictLimiter;
    } else if (pathname.startsWith("/api/ai")) {
      limiter = aiLimiter;
    } else if (pathname.startsWith("/api/kyc")) {
      limiter = kycLimiter;
    } else if (pathname.startsWith("/api/admin")) {
      limiter = adminLimiter;
    }

    try {
      const { success, limit, reset, remaining } = await limiter.limit(identifier);

      if (!success) {
        const accept = request.headers.get("accept");
        if (accept && accept.includes("text/html")) {
          return NextResponse.redirect(new URL("/blocked", request.url));
        }

        return new NextResponse(
          JSON.stringify({
            error: "Too many requests. Please wait a moment before trying again.",
            message: "Rate limit exceeded",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Limit": limit.toString(),
              "X-RateLimit-Remaining": remaining.toString(),
              "X-RateLimit-Reset": reset.toString(),
            },
          }
        );
      }
    } catch (error) {
      console.warn("[RateLimiter] Fail-open on Redis timeout/error:", error);
    }
  }

  // --- ADMIN ROUTES PROTECTION ---
  if (pathname.startsWith("/admin")) {
    if (!token?.id) {
      const signInUrl = new URL("/", request.url);
      signInUrl.searchParams.set("callbackUrl", pathname);
      return NextResponse.redirect(signInUrl);
    }

    const role = token.role as string | undefined;
    if (role !== "ADMIN" && role !== "SUPER_ADMIN") {
      return NextResponse.redirect(new URL("/unauthorized", request.url));
    }

    const SUPER_ADMIN_ONLY_ROUTES = [
      "/admin/billing",
      "/admin/settings",
      "/admin/monitoring",
      "/admin/analytics",
      "/admin/overview",
    ];

    const isSuperAdminRoute = SUPER_ADMIN_ONLY_ROUTES.some((route) =>
      pathname.startsWith(route)
    );
    if (isSuperAdminRoute && role !== "SUPER_ADMIN") {
      return NextResponse.redirect(new URL("/unauthorized", request.url));
    }

    if (pathname.startsWith("/admin/dashboard") && role === "SUPER_ADMIN") {
      return NextResponse.redirect(new URL("/admin/overview", request.url));
    }

    return NextResponse.next();
  }

  // --- LANDLORD ROUTES PROTECTION ---
  if (pathname.startsWith("/landlord")) {
    if (!token?.id) {
      const signInUrl = new URL("/", request.url);
      signInUrl.searchParams.set("callbackUrl", pathname);
      return NextResponse.redirect(signInUrl);
    }

    const role = token.role as string | undefined;
    if (role !== "LANDLORD") {
      return NextResponse.redirect(new URL("/unauthorized", request.url));
    }

    return NextResponse.next();
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/auth/:path*",
    "/admin/:path*",
    "/landlord/:path*",
    "/api/:path*",
    "/verify/:path*",
  ],
};
