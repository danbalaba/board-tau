import { cache as reactCache } from "react";
import { redirect } from "next/navigation";
import { db } from "./db";
import { cache as redisCache } from "./redis";

const RBAC_CACHE_TTL_SECONDS = 60;

interface CachedRbacUser {
  role: string;
  isActive: boolean;
  isPermanentlyBanned: boolean;
  permissions: string[];
}

export async function invalidateUserRbacCache(userId?: string): Promise<void> {
  try {
    if (userId) {
      await redisCache.del(`rbac:user:${userId}`);
    } else {
      await redisCache.delPattern("rbac:user:*");
    }
  } catch (err) {
    console.warn("[RBAC] Cache invalidation failed:", err);
  }
}

const getRbacUser = reactCache(async (userId: string): Promise<CachedRbacUser | null> => {
  const cacheKey = `rbac:user:${userId}`;
  try {
    const cached = (await redisCache.get(cacheKey)) as CachedRbacUser | null;
    if (cached) return cached;
  } catch {
    // Fallback to DB
  }

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      isActive: true,
      isPermanentlyBanned: true,
      roleRelation: {
        select: {
          permissions: true,
        },
      },
    },
  });

  if (!user) return null;

  const normalized: CachedRbacUser = {
    role: user.role,
    isActive: user.isActive !== false,
    isPermanentlyBanned: Boolean(user.isPermanentlyBanned),
    permissions: user.roleRelation?.permissions || [],
  };

  try {
    await redisCache.set(cacheKey, normalized, RBAC_CACHE_TTL_SECONDS);
  } catch {
    // Non-fatal
  }

  return normalized;
});

const SELF_MANAGEMENT_PERMISSIONS = [
  "UPDATE_PROFILE",
  "UPLOAD_AVATAR",
  "UPDATE_PASSWORD",
  "SEND_MESSAGES",
];

const DEFAULT_PERMISSIONS: Record<string, string[]> = {
  USER: [
    "FAVORITE_LISTING",
    "CREATE_INQUIRY",
    "VIEW_INQUIRIES",
    "VIEW_RESERVATIONS",
    "PAY_RESERVATION",
    "CREATE_REVIEW",
    "VIEW_REVIEWS",
    "UPDATE_PROFILE",
    "UPLOAD_AVATAR",
    "UPDATE_PASSWORD",
    "SEND_MESSAGES",
    "CREATE_HOST_APPLICATION",
  ],
  LANDLORD: [
    "VIEW_DASHBOARD",
    "VIEW_PROPERTIES",
    "CREATE_PROPERTY",
    "UPDATE_PROPERTY",
    "VIEW_ROOMS",
    "CREATE_ROOM",
    "UPDATE_ROOM",
    "MANAGE_INQUIRIES",
    "MANAGE_RESERVATIONS",
    "RESPOND_REVIEW",
    "VIEW_TENANT_PROFILE",
    "UPDATE_PROFILE",
    "UPLOAD_AVATAR",
    "UPDATE_PASSWORD",
    "SEND_MESSAGES",
  ],
  ADMIN: [
    "VIEW_MODERATION_QUEUE",
    "MODERATE_HOSTS",
    "MODERATE_LISTINGS",
    "MODERATE_REVIEWS",
    "MANAGE_USERS",
    "UPDATE_PROFILE",
    "UPLOAD_AVATAR",
    "UPDATE_PASSWORD",
    "SEND_MESSAGES",
  ],
  SUPER_ADMIN: ["*"],
};

/**
 * Checks if an active, unbanned user has a specific permission.
 */
export async function hasPermission(userId: string, permissionName: string): Promise<boolean> {
  if (!userId) return false;

  try {
    // 1. Always verify user exists and is neither suspended nor banned first
    const user = await getRbacUser(userId);
    if (!user || !user.isActive || user.isPermanentlyBanned) {
      return false;
    }

    // 2. Core self-management permissions for active accounts
    if (SELF_MANAGEMENT_PERMISSIONS.includes(permissionName)) {
      return true;
    }

    // 3. Super Admin override
    if (user.role === "SUPER_ADMIN") return true;

    // 4. Granular role permissions
    if (user.permissions.length > 0) {
      return user.permissions.includes(permissionName) || user.permissions.includes("*");
    }

    // 5. Fallback legacy role permissions
    const rolesPermissions = DEFAULT_PERMISSIONS[user.role] || [];
    return rolesPermissions.includes(permissionName) || rolesPermissions.includes("*");
  } catch (error) {
    console.error("Error checking permission for user:", { permission: permissionName, user: userId }, error);
    return false;
  }
}

export async function hasAnyPermission(userId: string, permissionNames: string[]): Promise<boolean> {
  if (!userId) return false;
  try {
    for (const name of permissionNames) {
      if (await hasPermission(userId, name)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function requirePermission(userId: string, permissionName: string) {
  const permitted = await hasPermission(userId, permissionName);
  if (!permitted) {
    throw new Error(`Forbidden: Missing permission ${permissionName}`);
  }
}

export async function requirePagePermission(userId: string, permissionName: string) {
  const permitted = await hasPermission(userId, permissionName);
  if (!permitted) {
    redirect("/unauthorized");
  }
}
