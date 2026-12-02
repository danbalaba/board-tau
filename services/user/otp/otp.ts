"use server";

import { revalidateTag } from "next/cache";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { generateAndStoreOTP, sendOTPEmail, verifyOTP as verifyOTPUtil } from "@/lib/otp";
import { validateEmail, validateOTP, sanitizeInput } from "@/lib/validators";
import { strictLimiter } from "@/lib/rate-limit";

async function enforceOtpRateLimit(scope: string, email: string): Promise<string | null> {
  if (process.env.NODE_ENV === "test") return null;
  try {
    const hdrs = await headers();
    const xff = hdrs.get("x-forwarded-for");
    const ip =
      hdrs.get("x-real-ip") ||
      (xff ? xff.split(",").map((s) => s.trim()).filter(Boolean).pop() : null) ||
      "127.0.0.1";
    const key = `otp:${scope}:${email.toLowerCase()}:${ip}`;
    const { success } = await strictLimiter.limit(key);
    if (!success) {
      return "Too many OTP attempts. Please wait a minute before trying again.";
    }
  } catch {
    // Fail-open if Redis/headers unavailable
  }
  return null;
}

export const sendOTP = async (email: string) => {
  try {
    const sanitizedEmail = sanitizeInput(email).toLowerCase();
    const emailError = validateEmail(sanitizedEmail);

    if (emailError) {
      return { error: emailError };
    }

    const rateError = await enforceOtpRateLimit("send", sanitizedEmail);
    if (rateError) {
      return { error: rateError };
    }

    // Only issue OTPs for real unverified accounts (prevents unauthenticated email bombing)
    const existingUser = await db.user.findUnique({
      where: { email: sanitizedEmail },
      select: { id: true, emailVerified: true },
    });

    if (!existingUser) {
      return { success: "If an unverified account exists for this email, an OTP has been sent." };
    }

    if (existingUser.emailVerified) {
      return { error: "This email address is already verified. Please log in." };
    }

    const otp = await generateAndStoreOTP(sanitizedEmail);
    await sendOTPEmail(sanitizedEmail, otp);
    return { success: "OTP sent to your email" };
  } catch (error: any) {
    console.error("Send OTP Error:", error);
    return { error: error.message || "Failed to send OTP" };
  }
};

export const verifyOTP = async (email: string, otp: string) => {
  try {
    const sanitizedEmail = sanitizeInput(email).toLowerCase();
    const sanitizedOTP = sanitizeInput(otp);

    const emailError = validateEmail(sanitizedEmail);
    const otpError = validateOTP(sanitizedOTP);

    if (emailError) {
      return { error: emailError };
    }

    if (otpError) {
      return { error: otpError };
    }

    const rateError = await enforceOtpRateLimit("verify", sanitizedEmail);
    if (rateError) {
      return { error: rateError };
    }

    const existingUser = await db.user.findUnique({
      where: { email: sanitizedEmail },
      select: { id: true, emailVerified: true },
    });
    if (!existingUser) {
      return { error: "Invalid or expired OTP" };
    }
    if (existingUser.emailVerified) {
      return { error: "This email address is already verified. Please log in." };
    }

    await verifyOTPUtil(sanitizedEmail, sanitizedOTP);

    revalidateTag("user", "layout");

    return { success: "Email verified successfully" };
  } catch (error: any) {
    console.error("OTP Verification Error:", error);
    return { error: error.message || "Failed to verify OTP" };
  }
};
