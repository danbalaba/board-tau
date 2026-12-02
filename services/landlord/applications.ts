"use server";

import { db } from "@/lib/db";
import { safeDeleteEdgeStoreFiles } from "@/lib/edgestore-server";
import { getCurrentUser } from "../user/user";
import { requireAdmin } from "@/lib/admin";
import { hasPermission, invalidateUserRbacCache } from "@/lib/rbac";
import { invalidateUserAuthCache } from "@/lib/auth";
import { acquireSingleFlightLock, releaseSingleFlightLock } from "@/lib/payments/idempotency";
import { 
  sendApplicationConfirmationEmail, 
  sendApplicationApprovalEmail, 
  sendApplicationRejectionEmail, 
  sendAdminApplicationNotification 
} from '../email/notifications';

/**
 * Interface representing the new 8-step Host Application data.
 * Focused on Identity and Legitimacy verification.
 */
interface HostApplicationData {
  businessInfo: {
    businessName: string;
    businessType: string;
    yearsExperience: string;
  };
  contactInfo: {
    fullName: string;
    phoneNumber: string;
    email: string;
    ownershipRole?: string;
  };
  selfieUrl: string;
  idCardUrl: string;
  businessPermitUrl: string;
  fireSafetyUrl: string;
  facadePhotoUrl: string;
  latlng: [number, number];
  additionalDocsUrl?: string;
}

/**
 * Creates a new host application in the database.
 * Optimized for the new identity-first verification flow.
 */
export const createHostApplication = async (data: HostApplicationData) => {
  const user = await getCurrentUser();
  if (!user) {
    throw new Error("Unauthorized: Please login to submit an application");
  }

  const lockKey = `lock:host-application:${user.id}`;
  const acquired = await acquireSingleFlightLock(lockKey, 20);
  if (!acquired) {
    throw new Error("Your host application is already being submitted. Please wait a moment.");
  }

  try {
  // Check if user already has an application
  const existingApplication = await db.hostApplication.findUnique({
    where: { userId: user.id },
  });

  if (existingApplication) {
    if (existingApplication.status === 'approved') {
      throw new Error("Your host application has already been approved! You are already a verified landlord.");
    }
    if (existingApplication.status === 'pending') {
      throw new Error("You already have a pending host application under review.");
    }

    // Final Server-side Validation for updates
    if (!data.businessInfo.businessName || data.businessInfo.businessName.length < 3) {
      throw new Error("Business name is too short");
    }

    if (!data.selfieUrl || !data.idCardUrl) {
      throw new Error("Biometric verification is required");
    }

    if (!data.businessPermitUrl || !data.fireSafetyUrl) {
      throw new Error("Legal compliance documents are required");
    }

    try {
      // Identify replaced document URLs and purge old files from EdgeStore
      const urlsToDelete: string[] = [];

      if (existingApplication.selfieUrl && data.selfieUrl && existingApplication.selfieUrl !== data.selfieUrl) {
        urlsToDelete.push(existingApplication.selfieUrl);
      }
      if (existingApplication.idCardUrl && data.idCardUrl && existingApplication.idCardUrl !== data.idCardUrl) {
        urlsToDelete.push(existingApplication.idCardUrl);
      }
      if (existingApplication.businessPermitUrl && data.businessPermitUrl && existingApplication.businessPermitUrl !== data.businessPermitUrl) {
        urlsToDelete.push(existingApplication.businessPermitUrl);
      }
      if (existingApplication.fireSafetyUrl && data.fireSafetyUrl && existingApplication.fireSafetyUrl !== data.fireSafetyUrl) {
        urlsToDelete.push(existingApplication.fireSafetyUrl);
      }
      if (existingApplication.facadePhotoUrl && data.facadePhotoUrl && existingApplication.facadePhotoUrl !== data.facadePhotoUrl) {
        urlsToDelete.push(existingApplication.facadePhotoUrl);
      }
      if (existingApplication.additionalDocsUrl && data.additionalDocsUrl && existingApplication.additionalDocsUrl !== data.additionalDocsUrl) {
        urlsToDelete.push(existingApplication.additionalDocsUrl);
      }

      if (urlsToDelete.length > 0) {
        console.log(`🧹 EdgeStore Clean-up: Purging ${urlsToDelete.length} replaced old application files...`);
        await safeDeleteEdgeStoreFiles('identityDocs', urlsToDelete);
      }

      // Update existing application record with latest submission data
      const updatedApplication = await db.hostApplication.update({
        where: { id: existingApplication.id },
        data: {
          businessInfo: data.businessInfo,
          contactInfo: data.contactInfo,
          selfieUrl: data.selfieUrl,
          idCardUrl: data.idCardUrl,
          businessPermitUrl: data.businessPermitUrl,
          fireSafetyUrl: data.fireSafetyUrl,
          facadePhotoUrl: data.facadePhotoUrl,
          latlng: data.latlng || [15.4822, 120.5963],
          additionalDocsUrl: data.additionalDocsUrl || "",
          status: 'pending',
          rejectedReason: null,
          rejectedBy: null
        },
      });

      // Send confirmation email (fire & forget)
      sendApplicationConfirmationEmail(user, updatedApplication as any).catch(err => {
        console.error("Confirmation email notification error:", err);
      });

      // Notify Super Admins & Admins via email (fire & forget)
      db.user.findMany({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } } }).then(adminUsers => {
        adminUsers.forEach((admin: any) => {
          sendAdminApplicationNotification(admin, updatedApplication as any).catch(err => {
            console.error("Admin notification email error:", err);
          });
        });
      }).catch(err => console.error("Admin user query error for notification:", err));

      return {
        success: true,
        data: updatedApplication,
        message: "Application updated and submitted successfully. Please wait for admin review."
      };
    } catch (error) {
      console.error("Submission Update Error:", error);
      throw new Error("Internal Server Error: Failed to update application.");
    }
  }

  // Final Server-side Validation
  if (!data.businessInfo.businessName || data.businessInfo.businessName.length < 3) {
    throw new Error("Business name is too short");
  }

  if (!data.selfieUrl || !data.idCardUrl) {
    throw new Error("Biometric verification is required");
  }

  if (!data.businessPermitUrl || !data.fireSafetyUrl) {
    throw new Error("Legal compliance documents are required");
  }

  try {
    // Create application using the new schema fields
    const application = await db.hostApplication.create({
      data: {
        userId: user.id,
        businessInfo: data.businessInfo,
        contactInfo: data.contactInfo,
        selfieUrl: data.selfieUrl,
        idCardUrl: data.idCardUrl,
        businessPermitUrl: data.businessPermitUrl,
        fireSafetyUrl: data.fireSafetyUrl,
        facadePhotoUrl: data.facadePhotoUrl,
        latlng: data.latlng || [15.4822, 120.5963],
        additionalDocsUrl: data.additionalDocsUrl || "",
        status: 'pending'
      },
    });

    // Send confirmation emails (fire and forget)
    sendApplicationConfirmationEmail(user, application as any).catch(err => {
      console.error("Confirmation email error:", err);
    });
    
    // Notify Super Admins & Admins via email (fire & forget)
    db.user.findMany({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } } }).then(adminUsers => {
      adminUsers.forEach((admin: any) => {
        sendAdminApplicationNotification(admin, application as any).catch(err => {
          console.error("Admin email alert error:", err);
        });
      });
    }).catch(err => console.error("Admin query error:", err));

    return {
      success: true,
      data: application,
      message: "Application submitted successfully. Please wait for admin review."
    };
  } catch (error: any) {
    if (error?.code === 'P2002') {
      throw new Error("You already have a host application on file.");
    }
    console.error("Submission Error:", error);
    throw new Error("Internal Server Error: Failed to save application.");
  }
  } finally {
    await releaseSingleFlightLock(lockKey);
  }
};

/**
 * Get the application for the currently logged-in user.
 */
export const getHostApplicationByUser = async () => {
  const user = await getCurrentUser();
  if (!user) return null;

  return await db.hostApplication.findUnique({
    where: { userId: user.id },
  });
};

/**
 * Admin: Get all applications with search and status filtering.
 */
export const getHostApplications = async (filter: { status?: string; search?: string; page?: number; limit?: number }) => {
  const admin = await requireAdmin();
  if (!(await hasPermission(admin.id, "MODERATE_HOSTS"))) {
    throw new Error("Forbidden: Missing MODERATE_HOSTS permission");
  }

  const { status, search, page = 1, limit = 10 } = filter;
  const safeLimit = Math.min(Math.max(1, Number(limit) || 10), 100);
  const safePage = Math.max(1, Number(page) || 1);

  const where: any = {};
  if (status) where.status = status;

  if (search) {
    where.OR = [
      { businessInfo: { path: ['businessName'], equals: search } },
      { contactInfo: { path: ['fullName'], equals: search } },
      { contactInfo: { path: ['email'], equals: search } }
    ];
  }

  const [applications, total] = await Promise.all([
    db.hostApplication.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
            phoneNumber: true,
          },
        },
      },
      take: safeLimit,
      skip: (safePage - 1) * safeLimit,
      orderBy: { createdAt: 'desc' }
    }),
    db.hostApplication.count({ where })
  ]);

  return {
    applications,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(total / safeLimit)
  };
};

/**
 * Admin: Update application status and grant Landlord role upon approval.
 */
export const updateApplicationStatus = async (id: string, status: 'approved' | 'rejected', _adminId?: string, reason?: string) => {
  const admin = await requireAdmin();
  if (!(await hasPermission(admin.id, "MODERATE_HOSTS"))) {
    throw new Error("Forbidden: Missing MODERATE_HOSTS permission");
  }

  // Atomic claim: only process once while status is pending
  const claimed = await db.hostApplication.updateMany({
    where: { id, status: 'pending' },
    data: {
      status,
      approvedBy: status === 'approved' ? admin.id : null,
      rejectedBy: status === 'rejected' ? admin.id : null,
      rejectedReason: status === 'rejected' ? reason : null
    }
  });

  if (claimed.count === 0) {
    throw new Error("Application not found or has already been processed");
  }

  const updatedApplication = await db.hostApplication.findUnique({
    where: { id },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
          role: true,
        },
      },
    },
  });

  if (!updatedApplication) throw new Error("Application not found");

  if (status === 'approved') {
    await db.user.update({
      where: { id: updatedApplication.userId },
      data: {
        role: 'LANDLORD',
        isVerifiedLandlord: true,
        landlordApprovedAt: new Date()
      }
    });
    await Promise.all([
      invalidateUserAuthCache(updatedApplication.userId),
      invalidateUserRbacCache(updatedApplication.userId),
    ]);
    if (updatedApplication.user) {
      sendApplicationApprovalEmail(updatedApplication.user as any, updatedApplication as any);
    }
  } else if (updatedApplication.user) {
    sendApplicationRejectionEmail(updatedApplication.user as any, updatedApplication as any, reason || 'Application rejected');
  }

  return updatedApplication;
};
