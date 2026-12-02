import crypto from 'crypto';
import { Resend } from 'resend';
import bcrypt from 'bcryptjs';
import React from 'react';
import { render } from '@react-email/render';
import { db } from '@/lib/db';
import { validateEmail, validateOTP, sanitizeInput } from '@/lib/validators';
import { acquireSingleFlightLock, releaseSingleFlightLock } from '@/lib/payments/idempotency';
import { invalidateUserAuthCache } from '@/lib/auth';
import OTPEmail from '@/emails/OTPEmail';
import InquiryOTPEmail from '@/emails/InquiryOTPEmail';

const resend = new Resend(process.env.RESEND_API_KEY || 're_dummy_key_for_build');

// Cryptographically secure 6-digit OTP
export const generateOTP = () => {
  return crypto.randomInt(100000, 1000000).toString();
};

export const sendOTPEmail = async (email: string, otp: string) => {
  const emailHtml = await render(React.createElement(OTPEmail, { otp }));

  const response = await resend.emails.send({
    from: `BoardTAU <${process.env.EMAIL_FROM}>`,
    to: email,
    subject: 'Your BoardTAU Email Verification OTP',
    html: emailHtml,
  });

  if (response.error) {
    throw new Error(response.error.message || 'Failed to send OTP email');
  }
  return response;
};

export const sendInquiryOTPEmail = async (email: string, otp: string, userName: string = 'User') => {
  const emailHtml = await render(React.createElement(InquiryOTPEmail, { otp, userName }));

  const response = await resend.emails.send({
    from: `BoardTAU <${process.env.EMAIL_FROM}>`,
    to: email,
    subject: 'Your BoardTAU Inquiry Verification OTP',
    html: emailHtml,
  });

  if (response.error) {
    throw new Error(response.error.message || 'Failed to send Inquiry OTP email');
  }
  return response;
};

export const generateAndStoreOTP = async (email: string) => {
  const sanitizedEmail = sanitizeInput(email).toLowerCase();

  const emailError = validateEmail(sanitizedEmail);
  if (emailError) {
    throw new Error(emailError);
  }

  // Acquire single-flight lock BEFORE bcrypt hashing so concurrent clicks cannot issue dual OTPs
  const lockKey = `lock:otp:gen:${sanitizedEmail}`;
  const acquired = await acquireSingleFlightLock(lockKey, 15);
  if (!acquired) {
    throw new Error('An OTP is already being generated for this email. Please wait a few seconds.');
  }

  try {
    const permanentlyLocked = await db.emailOTP.findFirst({
      where: {
        email: sanitizedEmail,
        isPermanentlyLocked: true,
      },
    });

    if (permanentlyLocked) {
      throw new Error('Your account has been temporarily locked. Please contact support@boardtau.com');
    }

    const activeLockout = await db.emailOTP.findFirst({
      where: {
        email: sanitizedEmail,
        lockoutUntil: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (activeLockout && activeLockout.lockoutUntil) {
      const remainingSeconds = Math.ceil((activeLockout.lockoutUntil.getTime() - Date.now()) / 1000);
      throw new Error(`Please wait ${remainingSeconds} seconds before requesting a new OTP.`);
    }

    const existingOTP = await db.emailOTP.findFirst({
      where: {
        email: sanitizedEmail,
        used: false,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existingOTP) {
      let resendCooldownSeconds: number;
      switch (existingOTP.lockoutPhase) {
        case 1: resendCooldownSeconds = 30; break;
        case 2: resendCooldownSeconds = 60; break;
        case 3: resendCooldownSeconds = 120; break;
        case 4: resendCooldownSeconds = 240; break;
        default: resendCooldownSeconds = 300; break;
      }

      const timeSinceLastRequest = Date.now() - existingOTP.createdAt.getTime();
      if (timeSinceLastRequest < resendCooldownSeconds * 1000) {
        const remainingSeconds = Math.ceil((resendCooldownSeconds * 1000 - timeSinceLastRequest) / 1000);
        throw new Error(`Please wait ${remainingSeconds} seconds before requesting a new OTP.`);
      }
    }

    const otp = generateOTP();
    const saltedOTP = `${process.env.OTP_SECRET || ''}${otp}`;
    const otpHash = await bcrypt.hash(saltedOTP, 12);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    if (existingOTP) {
      await db.emailOTP.update({
        where: { id: existingOTP.id },
        data: {
          otpHash,
          expiresAt,
          attempts: 0,
          lockoutUntil: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    } else {
      await db.emailOTP.create({
        data: {
          email: sanitizedEmail,
          otpHash,
          expiresAt,
          attempts: 0,
          used: false,
          lockoutPhase: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    }

    return otp;
  } finally {
    await releaseSingleFlightLock(lockKey);
  }
};

const getPhaseLockoutDuration = (phase: number): number => {
  if (phase === 1) return 60;
  if (phase === 2) return 120;
  if (phase === 3) return 240;
  return 86400;
};

export const verifyOTP = async (email: string, otp: string) => {
  const sanitizedEmail = sanitizeInput(email).toLowerCase();
  const sanitizedOTP = sanitizeInput(otp);

  const emailError = validateEmail(sanitizedEmail);
  const otpError = validateOTP(sanitizedOTP);

  if (emailError) throw new Error(emailError);
  if (otpError) throw new Error(otpError);

  const lockKey = `lock:otp:verify:${sanitizedEmail}`;
  const acquired = await acquireSingleFlightLock(lockKey, 10);
  if (!acquired) {
    throw new Error('Verification is already in progress. Please wait a moment.');
  }

  try {
    const permanentlyLocked = await db.emailOTP.findFirst({
      where: {
        email: sanitizedEmail,
        isPermanentlyLocked: true,
      },
    });

    if (permanentlyLocked) {
      throw new Error('Your account has been temporarily locked. Please contact support@boardtau.com');
    }

    const activeLockout = await db.emailOTP.findFirst({
      where: {
        email: sanitizedEmail,
        lockoutUntil: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (activeLockout && activeLockout.lockoutUntil) {
      const remainingSeconds = Math.ceil((activeLockout.lockoutUntil.getTime() - Date.now()) / 1000);
      throw new Error(`OTP attempt limit reached. Please try again in ${remainingSeconds} second(s).`);
    }

    // Always verify against the MOST RECENT active OTP record
    let otpRecord = await db.emailOTP.findFirst({
      where: {
        email: sanitizedEmail,
        expiresAt: { gt: new Date() },
        used: false,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!otpRecord) {
      throw new Error('Invalid or expired OTP');
    }

    const maxAttemptsPerPhase = 3;

    if (otpRecord.attempts >= maxAttemptsPerPhase) {
      if (otpRecord.lockoutUntil && otpRecord.lockoutUntil > new Date()) {
        const remainingSeconds = Math.ceil((otpRecord.lockoutUntil.getTime() - Date.now()) / 1000);
        throw new Error(`OTP attempt limit reached. Please try again in ${remainingSeconds} second(s).`);
      }

      await db.emailOTP.update({
        where: { id: otpRecord.id },
        data: {
          attempts: 0,
          updatedAt: new Date(),
        },
      });

      otpRecord = await db.emailOTP.findFirst({
        where: {
          email: sanitizedEmail,
          expiresAt: { gt: new Date() },
          used: false,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (!otpRecord) {
        throw new Error('Invalid or expired OTP');
      }
    }

    const saltedOTP = `${process.env.OTP_SECRET || ''}${sanitizedOTP}`;
    const isOTPValid = await bcrypt.compare(saltedOTP, otpRecord.otpHash);

    if (!isOTPValid) {
      // Atomic increment of attempts to prevent concurrent brute-force bypass
      const incremented = await db.emailOTP.update({
        where: { id: otpRecord.id },
        data: {
          attempts: { increment: 1 },
          updatedAt: new Date(),
        },
      });

      const newAttempts = incremented.attempts;
      const currentPhase = incremented.lockoutPhase;

      if (newAttempts >= maxAttemptsPerPhase) {
        const lockoutSeconds = getPhaseLockoutDuration(currentPhase);
        const lockoutUntil = new Date(Date.now() + lockoutSeconds * 1000);
        const nextPhase = currentPhase + 1;

        if (currentPhase >= 4) {
          await db.emailOTP.update({
            where: { id: otpRecord.id },
            data: {
              isPermanentlyLocked: true,
              lockoutUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
              updatedAt: new Date(),
            },
          });

          const suspendedUser = await db.user.update({
            where: { email: sanitizedEmail },
            data: {
              isActive: false,
              restrictedReason: 'Suspicious Activity: OTP Brute Force',
            },
            select: { id: true },
          });
          if (suspendedUser?.id) {
            await invalidateUserAuthCache(suspendedUser.id);
            const { invalidateUserRbacCache } = await import("@/lib/rbac");
            await invalidateUserRbacCache(suspendedUser.id);
          }

          throw new Error('AccountSuspended');
        }

        await db.emailOTP.update({
          where: { id: otpRecord.id },
          data: {
            lockoutUntil,
            lockoutPhase: nextPhase,
            updatedAt: new Date(),
          },
        });

        throw new Error(`OTP attempt limit reached. Please try again in ${lockoutSeconds} second(s).`);
      }

      const remainingAttempts = maxAttemptsPerPhase - newAttempts;
      throw new Error(`Invalid OTP. ${remainingAttempts} attempt(s) remaining.`);
    }

    // Atomic single-use claim: only one concurrent caller can consume the OTP
    const consumed = await db.emailOTP.updateMany({
      where: { id: otpRecord.id, used: false },
      data: { used: true, updatedAt: new Date() },
    });

    if (consumed.count === 0) {
      throw new Error('OTP has already been used');
    }

    await db.user.update({
      where: { email: sanitizedEmail },
      data: { emailVerified: new Date() } as any,
    });

    return true;
  } finally {
    await releaseSingleFlightLock(lockKey);
  }
};
