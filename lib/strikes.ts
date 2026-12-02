import { db } from "@/lib/db";
import { sendStrikeWarningEmail, sendBanNoticeEmail, sendSuspensionNoticeEmail } from "@/services/email/notifications";
import { executeCascadeCancellation } from "@/services/cascade-cancellation";
import { acquireSingleFlightLock, releaseSingleFlightLock } from "@/lib/payments/idempotency";
import { invalidateUserAuthCache } from "@/lib/auth";
import { invalidateUserRbacCache } from "@/lib/rbac";

export async function recordCancellationStrike(userId: string, entityId: string, reason: string) {
  if (!userId || !entityId) return;

  // 0. Serialize strike recording per (userId, entityId) to prevent double-cancel race conditions
  const entityLockKey = `lock:strike:${userId}:${entityId}`;
  const acquired = await acquireSingleFlightLock(entityLockKey, 30);
  if (!acquired) {
    return;
  }

  try {
    // 1. Idempotency check: never record more than 1 strike for the same cancelled entity
    const existingStrike = await db.userStrike.findFirst({
      where: { userId, entityId },
      select: { id: true },
    });

    if (existingStrike) {
      return;
    }

    try {
      await db.userStrike.create({
        data: {
          userId,
          reason,
          entityId,
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        return;
      }
      throw err;
    }

    // 2. Count strikes in the last 7 days
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const strikeCount = await db.userStrike.count({
      where: {
        userId,
        createdAt: {
          gte: sevenDaysAgo,
        },
      },
    });

    // 3. Fetch user details
    const user = await db.user.findUnique({
      where: { id: userId },
    });

    if (!user || user.isPermanentlyBanned) return;

    const suspensionCount = user.suspensionCount || 0;

    // 4. Apply Strike Rules with atomic escalation guards so concurrent cancels cannot double-escalate
    if (strikeCount === 2) {
      if (suspensionCount === 0) {
        await sendStrikeWarningEmail(
          user,
          2,
          "You have cancelled multiple inquiries or reservations recently. One more cancellation will result in a temporary account suspension.",
          false
        );
      } else {
        await sendStrikeWarningEmail(
          user,
          2,
          "You have been suspended before. One more cancellation will result in a PERMANENT LIFETIME BAN.",
          true
        );
      }
    } else if (strikeCount >= 3) {
      if (suspensionCount === 0) {
        // Atomic 1st-offense transition: only escalate if user is still active with suspensionCount === 0
        const suspended = await db.user.updateMany({
          where: {
            id: userId,
            suspensionCount: 0,
            isActive: { not: false },
            isPermanentlyBanned: false,
          },
          data: {
            isActive: false,
            suspensionCount: 1,
            restrictedReason: "Auto-Suspended (1st Offense): Excessive Cancellations",
            deletedAt: new Date(),
          },
        });

        if (suspended.count > 0) {
          await Promise.all([invalidateUserAuthCache(userId), invalidateUserRbacCache(userId)]);
          await sendSuspensionNoticeEmail(user, "Auto-Suspended (1st Offense): Excessive Cancellations");
          await executeCascadeCancellation(userId, "System Auto-Suspension: Excessive Cancellations");
        }
      } else {
        // Atomic repeat-offense transition: only ban once
        const banned = await db.user.updateMany({
          where: {
            id: userId,
            suspensionCount: { gte: 1 },
            isPermanentlyBanned: false,
          },
          data: {
            isActive: false,
            isPermanentlyBanned: true,
            restrictedReason: "LIFETIME BAN: Repeat Offense (Excessive Cancellations)",
            deletedAt: new Date(),
          },
        });

        if (banned.count > 0) {
          await Promise.all([invalidateUserAuthCache(userId), invalidateUserRbacCache(userId)]);
          await sendBanNoticeEmail(
            user,
            "Accumulating 3 strikes due to repeated cancellations after a previous suspension."
          );
          await executeCascadeCancellation(
            userId,
            "System LIFETIME BAN: Repeat Offense (Excessive Cancellations)",
            true
          );
        }
      }
    }
  } finally {
    await releaseSingleFlightLock(entityLockKey);
  }
}
