import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { ApiResponseFormatter } from '@/lib/api-response';
import { PrismaErrorHandler } from '@/lib/prisma-error-handler';
import { getServerSession } from 'next-auth';
import { authOptions, invalidateUserAuthCache } from '@/lib/auth';
import { invalidateUserRbacCache } from '@/lib/rbac';
import { logAdminAction } from '@/lib/admin';

const SAFE_REVIEW_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  image: true,
  role: true,
};

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    // Check authentication
    const session = await getServerSession(authOptions);
    const role = session?.user?.role;
    if (!session || (role !== 'ADMIN' && role !== 'SUPER_ADMIN')) {
      return NextResponse.json(
        ApiResponseFormatter.error('Unauthorized', 'Admin or Super admin access required'),
        { status: 401 }
      );
    }

    const { hasPermission } = await import("@/lib/rbac");
    const permitted = await hasPermission(session.user.id, "MODERATE_REVIEWS");
    if (!permitted) return NextResponse.json(
      ApiResponseFormatter.error('Forbidden', 'Missing permission MODERATE_REVIEWS'),
      { status: 403 }
    );

    const { action, reason, banUser } = await req.json();

    if (!['approve', 'reject', 'archive', 'unarchive'].includes(action)) {
      return NextResponse.json(
        ApiResponseFormatter.error('Invalid action', 'Action must be "approve", "reject", "archive", or "unarchive"'),
        { status: 400 }
      );
    }

    // Process the decision
    if (action === 'archive' || action === 'unarchive') {
      const isArchiving = action === 'archive';
      const updatedReview = await db.review.update({
        where: { id },
        data: { isArchived: isArchiving },
        include: { user: { select: SAFE_REVIEW_USER_SELECT } }
      });
      
      await logAdminAction({
        adminId: session.user.id,
        action: isArchiving ? 'Archive Review' : 'Unarchive Review',
        entityType: 'Review',
        entityId: id,
        details: `${isArchiving ? 'Archived' : 'Unarchived'} review. Reason: ${reason || 'No reason provided'}`,
        ipAddress: req.headers.get('x-forwarded-for') || '127.0.0.1',
        userAgent: req.headers.get('user-agent')
      });

      // Add to Moderation Activity Feed
      await db.moderationLog.create({
        data: {
          adminId: session.user.id,
          action: isArchiving ? 'archived' : 'unarchived',
          entityType: 'review',
          entityId: id,
          entityTitle: `Review from ${updatedReview.user?.name || 'User'}`,
          notes: reason || (isArchiving ? 'Archived by admin' : 'Restored by admin'),
        }
      });
      
      return NextResponse.json(
        ApiResponseFormatter.success(updatedReview, `Review ${isArchiving ? 'archived' : 'restored'} successfully`)
      );
    }

    const status = action === 'approve' ? 'approved' : 'rejected';

    // Atomic state-transition guard: prevent duplicate review moderation actions
    const claimed = await db.review.updateMany({
      where: {
        id,
        status: { not: status },
      },
      data: {
        status,
      },
    });

    if (claimed.count === 0) {
      return NextResponse.json(
        ApiResponseFormatter.error('Conflict', `Review is already ${status} or does not exist.`),
        { status: 409 }
      );
    }

    const updatedReview = await db.review.findUnique({
      where: { id },
      include: { user: { select: SAFE_REVIEW_USER_SELECT } }
    });

    if (!updatedReview) {
      return NextResponse.json(
        ApiResponseFormatter.error('Not Found', 'Review not found'),
        { status: 404 }
      );
    }

    // Handle optional 1-click suspend with strict role hierarchy & permission check
    if (banUser && action === 'reject' && updatedReview.userId) {
      const canManageUsers = await hasPermission(session.user.id, 'MANAGE_USERS');
      const targetRole = updatedReview.user?.role;
      const isProtectedTarget = targetRole === 'SUPER_ADMIN' || (targetRole === 'ADMIN' && role !== 'SUPER_ADMIN');

      if (!canManageUsers || isProtectedTarget) {
        return NextResponse.json(
          ApiResponseFormatter.error('Forbidden', 'Insufficient privileges to suspend this user account.'),
          { status: 403 }
        );
      }

      await db.user.update({
        where: { id: updatedReview.userId },
        data: { 
          isActive: false,
          deletedAt: new Date()
        }
      });
      await Promise.all([
        invalidateUserAuthCache(updatedReview.userId),
        invalidateUserRbacCache(updatedReview.userId),
      ]);
      
      await logAdminAction({
        adminId: session.user.id,
        action: 'Suspend User',
        entityType: 'User',
        entityId: updatedReview.userId,
        details: `System Admin ${session.user.name || 'Admin'} suspended user ${updatedReview.user?.name || 'Anonymous'} while rejecting their review. Reason: ${reason || 'No reason provided'}`,
        ipAddress: req.headers.get('x-forwarded-for') || '127.0.0.1',
        userAgent: req.headers.get('user-agent')
      });
    }

    // Log the admin action for the review
    await logAdminAction({
      adminId: session.user.id,
      action: action === 'approve' ? 'Approve Review' : 'Reject Review',
      entityType: 'Review',
      entityId: id,
      details: `${action === 'approve' ? 'Approved' : 'Rejected'} review. Reason: ${reason || 'No reason provided'}`,
      ipAddress: req.headers.get('x-forwarded-for') || '127.0.0.1',
      userAgent: req.headers.get('user-agent')
    });

    // Add to Moderation Activity Feed
    await db.moderationLog.create({
      data: {
        adminId: session.user.id,
        action: status, // 'approved' or 'rejected'
        entityType: 'review',
        entityId: id,
        entityTitle: `Review from ${updatedReview.user?.name || 'User'}`,
        notes: reason || null,
      }
    });

    return NextResponse.json(
      ApiResponseFormatter.success(updatedReview, `Review ${status} successfully`)
    );
  } catch (error) {
    const errorResponse = PrismaErrorHandler.handle(error);
    return NextResponse.json(
      ApiResponseFormatter.error(errorResponse.message, 'Failed to process review decision', errorResponse.details),
      { status: errorResponse.status }
    );
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    // Check authentication
    const session = await getServerSession(authOptions);
    const role = session?.user?.role;
    
    // Only SUPER_ADMIN can soft delete
    if (!session || role !== 'SUPER_ADMIN') {
      return NextResponse.json(
        ApiResponseFormatter.error('Unauthorized', 'Super admin access required to delete'),
        { status: 401 }
      );
    }

    const { hasPermission } = await import("@/lib/rbac");
    const permitted = await hasPermission(session.user.id, "MODERATE_REVIEWS");
    if (!permitted) return NextResponse.json(
      ApiResponseFormatter.error('Forbidden', 'Missing permission MODERATE_REVIEWS'),
      { status: 403 }
    );

    // Soft delete by setting deletedAt
    const deletedReview = await db.review.update({
      where: { id },
      data: {
        deletedAt: new Date(),
      }
    });

    await logAdminAction({
      adminId: session.user.id,
      action: 'Delete Review',
      entityType: 'Review',
      entityId: id,
      details: 'Super Admin soft-deleted review',
      ipAddress: req.headers.get('x-forwarded-for') || '127.0.0.1',
      userAgent: req.headers.get('user-agent')
    });

    // Add to Moderation Activity Feed
    await db.moderationLog.create({
      data: {
        adminId: session.user.id,
        action: 'deleted',
        entityType: 'review',
        entityId: id,
        entityTitle: `Review ID: ${deletedReview.id}`,
        notes: 'Soft deleted by Super Admin',
      }
    });

    return NextResponse.json(
      ApiResponseFormatter.success({ id: deletedReview.id }, 'Review deleted successfully')
    );
  } catch (error) {
    const errorResponse = PrismaErrorHandler.handle(error);
    return NextResponse.json(
      ApiResponseFormatter.error(errorResponse.message, 'Failed to delete review', errorResponse.details),
      { status: errorResponse.status }
    );
  }
}
