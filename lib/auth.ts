import bcrypt from 'bcryptjs';
import { AuthOptions } from "next-auth";
import { PrismaAdapter } from "@next-auth/prisma-adapter";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import FacebookProvider from "next-auth/providers/facebook";
import { db } from "./db";
import { cache } from "./redis";
import { validateEmail, validatePassword, sanitizeInput } from "./validators";
import { triggerLoginSecurityAlert } from "@/services/auth-security";
import { getPostHogClient } from "@/lib/posthog-server";

const USER_AUTH_CACHE_TTL_SECONDS = 60;
const AUTH_RECHECK_INTERVAL_MS = 60 * 1000;

interface CachedAuthUser {
  securityVersion: number;
  role: string;
  isVerifiedLandlord: boolean;
  isActive: boolean;
  isPermanentlyBanned: boolean;
  name: string | null;
  image: string | null;
}

export async function invalidateUserAuthCache(userId: string): Promise<void> {
  if (!userId) return;
  try {
    await cache.del(`user:auth:${userId}`);
  } catch (err) {
    console.warn(`[AuthCache] Failed to invalidate auth cache for ${userId}:`, err);
  }
}

async function getCachedAuthUser(userId: string): Promise<CachedAuthUser | null> {
  const cacheKey = `user:auth:${userId}`;
  try {
    const cached = (await cache.get(cacheKey)) as CachedAuthUser | null;
    if (cached) return cached;
  } catch {
    // Fallback to DB on Redis miss/error
  }

  const dbUser = await db.user.findUnique({
    where: { id: userId },
    select: {
      securityVersion: true,
      role: true,
      isVerifiedLandlord: true,
      isActive: true,
      isPermanentlyBanned: true,
      name: true,
      image: true,
    },
  });

  if (!dbUser) return null;

  const normalized: CachedAuthUser = {
    securityVersion: dbUser.securityVersion ?? 1,
    role: dbUser.role,
    isVerifiedLandlord: Boolean(dbUser.isVerifiedLandlord),
    isActive: dbUser.isActive !== false,
    isPermanentlyBanned: Boolean(dbUser.isPermanentlyBanned),
    name: dbUser.name ?? null,
    image: dbUser.image ?? null,
  };

  try {
    await cache.set(cacheKey, normalized, USER_AUTH_CACHE_TTL_SECONDS);
  } catch {
    // Non-fatal
  }

  return normalized;
}

export const authOptions: AuthOptions = {
  adapter: PrismaAdapter(db),
  providers: [
    FacebookProvider({
      clientId: process.env.FACEBOOK_CLIENT_ID as string,
      clientSecret: process.env.FACEBOOK_CLIENT_SECRET as string,
      allowDangerousEmailAccountLinking: false,
      profile(profile) {
        return {
          id: profile.id,
          name: profile.name,
          email: profile.email || `${profile.id}@facebook.com`,
          image: profile.picture?.data?.url,
        };
      },
    }),
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID as string,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
      allowDangerousEmailAccountLinking: false,
      profile(profile) {
        return {
          id: profile.sub,
          name: profile.name,
          email: profile.email || `${profile.sub}@google.com`,
          image: profile.picture,
        };
      },
    }),
    CredentialsProvider({
      name: "credentials",
      credentials: {
        email: { label: "email", type: "text" },
        password: {
          label: "password",
          type: "password",
        },
      },

      async authorize(credentials) {
        const sanitizedEmail = sanitizeInput(credentials?.email || "");
        const sanitizedPassword = credentials?.password || "";

        const emailError = validateEmail(sanitizedEmail);
        const passwordError = validatePassword(sanitizedPassword);

        if (emailError || passwordError) {
          throw new Error("Invalid credentials");
        }

        const user = await db.user.findUnique({
          where: {
            email: sanitizedEmail,
          },
        });

        if (!user) throw new Error("Invalid credentials");

        // 1. Check for Login Lockout (Brute-force)
        if (user.loginLockoutUntil && user.loginLockoutUntil > new Date()) {
          const remainingMinutes = Math.ceil((user.loginLockoutUntil.getTime() - Date.now()) / (1000 * 60));
          throw new Error(`Account locked due to multiple failed attempts. Please try again in ${remainingMinutes} minute(s).`);
        }

        // 2. Check for permanent OTP lock
        const otpLock = await db.emailOTP.findFirst({
          where: {
            email: sanitizedEmail,
            isPermanentlyLocked: true,
          },
        });

        if (otpLock) {
          throw new Error('AccountLocked');
        }

        // 3. Strike System / Admin Suspension Check
        if (user.isPermanentlyBanned) {
          throw new Error(`AccountBanned:${sanitizedEmail}`);
        }
        if (user.isActive === false) {
          throw new Error(`AccountSuspended:${sanitizedEmail}`);
        }

        if (!user.password) throw new Error("Invalid credentials");

        // 4. Skip email verification for admin users
        if (!user.emailVerified && user.role !== "ADMIN" && user.role !== "SUPER_ADMIN") {
          throw new Error("Email not verified. Please verify your email first.");
        }

        const isCorrectPassword = await bcrypt.compare(
          sanitizedPassword,
          user.password
        );

        if (!isCorrectPassword) {
          const newAttempts = (user.failedLoginAttempts || 0) + 1;
          let lockoutUntil = null;

          if (newAttempts >= 5) {
            lockoutUntil = new Date(Date.now() + 15 * 60 * 1000); // 15-minute brute-force lockout
          }

          await db.user.update({
            where: { id: user.id },
            data: {
              failedLoginAttempts: newAttempts,
              loginLockoutUntil: lockoutUntil,
            },
          });

          throw new Error("Invalid credentials");
        }

        // 5. Success - Reset failed attempts
        await db.user.update({
          where: { id: user.id },
          data: {
            failedLoginAttempts: 0,
            loginLockoutUntil: null,
          },
        });

        return user;
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account }) {
      // 0. Check for permanent OTP lock for ALL providers (Credentials, Google, Facebook)
      if (user.email) {
        const otpLock = await db.emailOTP.findFirst({
          where: {
            email: user.email,
            isPermanentlyLocked: true,
          },
        });

        if (otpLock) {
          throw new Error(`AccountLocked:${user.email}`);
        }
      }

      // Check for login lockout / ban / suspension during OAuth as well
      if (user.email) {
        const dbUser = await db.user.findUnique({
          where: { email: user.email },
          select: { loginLockoutUntil: true, isActive: true, isPermanentlyBanned: true },
        });

        if (dbUser?.loginLockoutUntil && dbUser.loginLockoutUntil > new Date()) {
          throw new Error(`AccountLocked:${user.email}`);
        }
        if (dbUser?.isPermanentlyBanned) {
          throw new Error(`AccountBanned:${user.email}`);
        }
        if (dbUser?.isActive === false) {
          throw new Error(`AccountSuspended:${user.email}`);
        }
      }

      // Trigger New Login Email Notification (background)
      if (user.email) {
        Promise.resolve(
          triggerLoginSecurityAlert({
            email: user.email,
            name: user.name,
          })
        ).catch((err) => console.error("[Auth] Failed login security alert:", err));
      }

      // Update last login timestamp for valid MongoDB ObjectId
      if (user.id && /^[0-9a-fA-F]{24}$/.test(user.id)) {
        try {
          await db.user.update({
            where: { id: user.id },
            data: { lastLogin: new Date() },
          });
        } catch (error) {
          console.error("Failed to update lastLogin:", error);
        }
      }

      let allowSignIn = true;

      // For Google and Facebook OAuth — only mark emailVerified if this OAuth account is already linked
      if (user.email && (account?.provider === "google" || account?.provider === "facebook")) {
        const existingUser = await db.user.findUnique({
          where: { email: user.email },
          select: {
            id: true,
            emailVerified: true,
            accounts: {
              where: { provider: account.provider },
              select: { id: true },
              take: 1,
            },
          },
        });

        if (existingUser && !existingUser.emailVerified && existingUser.accounts.length > 0) {
          await db.user.update({
            where: { id: existingUser.id },
            data: { emailVerified: new Date() } as any,
          });
        }
      }

      // For credentials, require email verification (except ADMIN / SUPER_ADMIN)
      if (account?.provider === "credentials" && user.email) {
        const userFromDb = await db.user.findUnique({
          where: { email: user.email },
          select: { emailVerified: true, role: true },
        });
        if (userFromDb?.role !== "ADMIN" && userFromDb?.role !== "SUPER_ADMIN") {
          allowSignIn = !!userFromDb?.emailVerified;
        }
      }

      if (!allowSignIn) {
        return false;
      }

      // Capture sign-in event server-side
      if (user.id) {
        try {
          const posthog = getPostHogClient();
          posthog.identify({
            distinctId: user.id,
            properties: { name: user.name, role: (user as any).role },
          });
          posthog.capture({
            distinctId: user.id,
            event: "user_signed_in",
            properties: { provider: account?.provider ?? "unknown" },
          });
          await posthog.flush();
        } catch (phErr) {
          console.error("PostHog sign-in capture failed:", phErr);
        }
      }

      return true;
    },

    async session({ token, session }) {
      if ((token as any).isInvalid) {
        return {
          ...session,
          user: null,
        } as any;
      }

      if (token) {
        session.user.id = token.id;
        session.user.name = token.name;
        session.user.email = token.email;
        session.user.role = token.role;
        session.user.emailVerified = token.emailVerified;
        session.user.isVerifiedLandlord = token.isVerifiedLandlord;
        session.user.image = (token as any).image;
        session.user.securityVersion = (token as any).securityVersion;
      }

      return session;
    },

    async jwt({ token, user, account, trigger }) {
      if (user) {
        return {
          ...token,
          id: user.id,
          role: (user as any).role || "USER",
          emailVerified: (user as any).emailVerified || new Date(),
          isVerifiedLandlord: (user as any).isVerifiedLandlord || false,
          image: user.image,
          securityVersion: (user as any).securityVersion || 1,
          authCheckedAt: Date.now(),
        } as any;
      }

      // Security check: verify securityVersion and active/banned status via 60s Redis cache
      // (instantly evicted on password changes, role changes, or bans via invalidateUserAuthCache)
      if (token.id) {
        const lastChecked = Number((token as any).authCheckedAt || 0);
        const shouldRefresh =
          trigger === "update" || Date.now() - lastChecked >= AUTH_RECHECK_INTERVAL_MS;

        if (shouldRefresh || !(token as any).authCheckedAt) {
          try {
            const dbUser = await getCachedAuthUser(token.id as string);

            if (!dbUser) return { isInvalid: true } as any;

            if (dbUser.securityVersion !== ((token as any).securityVersion ?? 1)) {
              return { isInvalid: true } as any;
            }

            if (dbUser.isActive === false || dbUser.isPermanentlyBanned === true) {
              return { isInvalid: true } as any;
            }

            token.role = dbUser.role;
            token.isVerifiedLandlord = dbUser.isVerifiedLandlord;
            if (dbUser.name !== null) token.name = dbUser.name;
            if (dbUser.image !== null) (token as any).image = dbUser.image;
            (token as any).authCheckedAt = Date.now();
          } catch (error) {
            console.error("Error verifying securityVersion:", error);
          }
        }
      }

      if ((account?.provider === "google" || account?.provider === "facebook") && !token.emailVerified) {
        (token as any).emailVerified = new Date();
      }

      return token;
    },
  },
  pages: {
    signIn: "/",
  },
  session: {
    strategy: "jwt",
  },
  secret: process.env.NEXTAUTH_SECRET,
};
