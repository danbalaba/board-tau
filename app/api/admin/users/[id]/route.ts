import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getServerSession } from 'next-auth';
import { authOptions, invalidateUserAuthCache } from '@/lib/auth';
import { invalidateUserRbacCache } from '@/lib/rbac';
import { logAdminAction } from '@/lib/admin';
import { sendSuspensionNoticeEmail, sendBanNoticeEmail, sendReactivationEmail } from '@/services/email/notifications';
import { executeCascadeCancellation } from '@/services/cascade-cancellation';
import { pusherServer } from '@/lib/pusher';

const SAFE_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  image: true,
  role: true,
  roleId: true,
  isActive: true,
  isPermanentlyBanned: true,
  restrictedReason: true,
  isVerifiedLandlord: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
  lastLogin: true,
};

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json(
        { message: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    const { hasPermission } = await import("@/lib/rbac");
    const permitted = await hasPermission(session.user.id, "MANAGE_USERS");
    if (!permitted) {
      return NextResponse.json(
        { message: 'Forbidden. Missing MANAGE_USERS permission' },
        { status: 403 }
      );
    }

    const resolvedParams = await params;
    const id = resolvedParams.id;

    // Find the user to ensure they exist
    const user = await db.user.findFirst({
      where: {
        id,
      },
    });

    if (!user) {
      return NextResponse.json(
        { message: 'User not found' },
        { status: 404 }
      );
    }

    // Safeguard: Lockout & Role Hierarchy prevention
    if ((user.role as string) === 'SUPER_ADMIN') {
      return NextResponse.json(
        { message: 'Lockout prevention: Cannot delete a Super Admin user.' },
        { status: 403 }
      );
    }
    if ((user.role as string) === 'ADMIN' && session.user.role !== 'SUPER_ADMIN') {
      return NextResponse.json(
        { message: 'Forbidden: Only Super Admins can delete Admin accounts.' },
        { status: 403 }
      );
    }

    // Delete the user
    await db.user.delete({
      where: {
        id,
      },
    });
    await Promise.all([invalidateUserAuthCache(id), invalidateUserRbacCache(id)]);

    // Log the admin action
    await logAdminAction({
      adminId: session.user.id,
      action: 'Delete User',
      entityType: 'User',
      entityId: id,
      details: `Deleted user: ${user.name || 'Unknown'} (${user.email || 'No email'})`,
      ipAddress: request.headers.get('x-forwarded-for') || '127.0.0.1',
      userAgent: request.headers.get('user-agent')
    });

    return NextResponse.json({
      message: 'User deleted successfully',
    });
  } catch (error) {
    console.error('Error deleting user:', error);
    return NextResponse.json(
      { message: 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json(
        { message: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    const { hasPermission } = await import("@/lib/rbac");
    const permitted = await hasPermission(session.user.id, "MANAGE_USERS");
    if (!permitted) {
      return NextResponse.json(
        { message: 'Forbidden. Missing MANAGE_USERS permission' },
        { status: 403 }
      );
    }

    const resolvedParams = await params;
    const id = resolvedParams.id;
    const body = await request.json();

    // Find the user to ensure they exist
    const user = await db.user.findFirst({
      where: {
        id,
      },
    });

    if (!user) {
      return NextResponse.json(
        { message: 'User not found' },
        { status: 404 }
      );
    }

    // Enforce strict role hierarchy: ADMIN cannot modify ADMIN/SUPER_ADMIN or assign ADMIN/SUPER_ADMIN
    const requestedRole = body.role ? String(body.role).trim().toUpperCase() : undefined;
    if (session.user.role !== 'SUPER_ADMIN') {
      if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') {
        return NextResponse.json(
          { message: 'Forbidden: Only Super Admins can modify Admin or Super Admin accounts.' },
          { status: 403 }
        );
      }
      if (requestedRole === 'SUPER_ADMIN' || requestedRole === 'ADMIN') {
        return NextResponse.json(
          { message: 'Forbidden: Only Super Admins can assign Admin or Super Admin roles.' },
          { status: 403 }
        );
      }
      if (body.status === 'banned') {
        return NextResponse.json(
          { message: 'Forbidden: Only Super Admins can permanently ban accounts.' },
          { status: 403 }
        );
      }
    }

    // Map status to isActive and deletedAt
    const updateData: any = {
      ...(body.name !== undefined && { name: body.name }),
      ...(body.email !== undefined && { email: body.email }),
      ...(requestedRole && { role: requestedRole }),
    };

    if (body.status === 'active') {
      updateData.isActive = true;
      updateData.isPermanentlyBanned = false;
      updateData.restrictedReason = null;
      updateData.deletedAt = null;
      
      // Wipe strike history when unsuspending/unbanning
      await db.userStrike.deleteMany({
        where: { userId: id }
      });
    } else if (body.status === 'inactive') {
      updateData.isActive = false;
      updateData.isPermanentlyBanned = false;
      updateData.deletedAt = null;
    } else if (body.status === 'suspended') {
      updateData.isActive = false;
      updateData.isPermanentlyBanned = false;
      updateData.restrictedReason = "Suspended by Admin";
      updateData.deletedAt = new Date();
    } else if (body.status === 'banned') {
      updateData.isActive = false;
      updateData.isPermanentlyBanned = true;
      updateData.restrictedReason = "Permanently Banned by Super Admin";
      updateData.deletedAt = new Date();
    }

    // Update the user (strip password & passwordHistory from response)
    const updatedUser = await db.user.update({
      where: {
        id,
      },
      data: updateData,
      select: SAFE_USER_SELECT,
    });
    await Promise.all([invalidateUserAuthCache(id), invalidateUserRbacCache(id)]);

    // Send notifications based on status change
    try {
      if (body.status === 'active' && (!user.isActive || user.isPermanentlyBanned)) {
        await sendReactivationEmail(updatedUser);
        if (updatedUser.email) {
          await pusherServer.trigger(`user-status-${updatedUser.email}`, 'account-restored', { status: 'active' });
        }
      } else if (body.status === 'suspended' && user.isActive) {
        await sendSuspensionNoticeEmail(updatedUser, "Suspended by Admin");
        await executeCascadeCancellation(id, "Suspended by Admin");
      } else if (body.status === 'banned' && !user.isPermanentlyBanned) {
        await sendBanNoticeEmail(updatedUser, "Permanently Banned by Super Admin");
        await executeCascadeCancellation(id, "Permanently Banned by Super Admin", true);
      }
    } catch (notificationError) {
      console.error('Failed to send user update notifications:', notificationError);
    }

    // Log the admin action
    await logAdminAction({
      adminId: session.user.id,
      action: 'Update User',
      entityType: 'User',
      entityId: id,
      details: `Updated user details and role to ${body.role || user.role} and status to ${body.status || 'active'}`,
      ipAddress: request.headers.get('x-forwarded-for') || '127.0.0.1',
      userAgent: request.headers.get('user-agent')
    });

    return NextResponse.json({
      message: 'User updated successfully',
      data: updatedUser,
    });
  } catch (error) {
    console.error('Error updating user:', error);
    return NextResponse.json(
      { message: 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json(
        { message: 'Unauthorized' },
        { status: 401 }
      );
    }
    
    const { hasPermission } = await import("@/lib/rbac");
    const permitted = await hasPermission(session.user.id, "MANAGE_USERS");
    if (!permitted) {
      return NextResponse.json(
        { message: 'Forbidden. Missing MANAGE_USERS permission' },
        { status: 403 }
      );
    }

    const resolvedParams = await params;
    const id = resolvedParams.id;
    const body = await request.json();

    // Find the user to ensure they exist
    const user = await db.user.findFirst({
      where: {
        id,
      },
    });

    if (!user) {
      return NextResponse.json(
        { message: 'User not found' },
        { status: 404 }
      );
    }

    // Enforce strict role hierarchy on PATCH as well
    const requestedRole = body.role ? String(body.role).trim().toUpperCase() : undefined;
    if (session.user.role !== 'SUPER_ADMIN') {
      if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') {
        return NextResponse.json(
          { message: 'Forbidden: Only Super Admins can modify Admin or Super Admin accounts.' },
          { status: 403 }
        );
      }
      if (requestedRole === 'SUPER_ADMIN' || requestedRole === 'ADMIN') {
        return NextResponse.json(
          { message: 'Forbidden: Only Super Admins can assign Admin or Super Admin roles.' },
          { status: 403 }
        );
      }
      if (body.status === 'banned') {
        return NextResponse.json(
          { message: 'Forbidden: Only Super Admins can permanently ban accounts.' },
          { status: 403 }
        );
      }
    }

    // Handle status patch
    const updateData: any = {};
    if (body.status) {
      if (body.status === 'active') {
        updateData.isActive = true;
        updateData.isPermanentlyBanned = false;
        updateData.restrictedReason = null;
        updateData.deletedAt = null;
        
        // Wipe strike history when unsuspending/unbanning
        await db.userStrike.deleteMany({
          where: { userId: id }
        });
      } else if (body.status === 'inactive') {
        updateData.isActive = false;
        updateData.isPermanentlyBanned = false;
        updateData.deletedAt = null;
      } else if (body.status === 'suspended') {
        updateData.isActive = false;
        updateData.isPermanentlyBanned = false;
        updateData.restrictedReason = "Suspended by Admin";
        updateData.deletedAt = new Date();
      } else if (body.status === 'banned') {
        updateData.isActive = false;
        updateData.isPermanentlyBanned = true;
        updateData.restrictedReason = "Permanently Banned by Super Admin";
        updateData.deletedAt = new Date();
      }
    }

    // Update other fields if provided
    if (body.name) updateData.name = body.name;
    if (body.email) updateData.email = body.email;
    if (requestedRole) updateData.role = requestedRole;

    const updatedUser = await db.user.update({
      where: {
        id,
      },
      data: updateData,
      select: SAFE_USER_SELECT,
    });
    await Promise.all([invalidateUserAuthCache(id), invalidateUserRbacCache(id)]);

    // Send notifications based on status change
    if (body.status) {
      try {
        if (body.status === 'active' && (!user.isActive || user.isPermanentlyBanned)) {
          await sendReactivationEmail(updatedUser);
          if (updatedUser.email) {
            await pusherServer.trigger(`user-status-${updatedUser.email}`, 'account-restored', { status: 'active' });
          }
        } else if (body.status === 'suspended' && user.isActive) {
          await sendSuspensionNoticeEmail(updatedUser, "Suspended by Admin");
          await executeCascadeCancellation(id, "Suspended by Admin");
        } else if (body.status === 'banned' && !user.isPermanentlyBanned) {
          await sendBanNoticeEmail(updatedUser, "Permanently Banned by Super Admin");
          await executeCascadeCancellation(id, "Permanently Banned by Super Admin", true);
        }
      } catch (notificationError) {
        console.error('Failed to send user update notifications:', notificationError);
      }
    }

    // Log the admin action
    await logAdminAction({
      adminId: session.user.id,
      action: 'Patch User',
      entityType: 'User',
      entityId: id,
      details: `Patched user fields: ${Object.keys(updateData).join(', ')}`,
      ipAddress: request.headers.get('x-forwarded-for') || '127.0.0.1',
      userAgent: request.headers.get('user-agent')
    });

    return NextResponse.json({
      message: 'User updated successfully',
      data: updatedUser,
    });
  } catch (error) {
    console.error('Error updating user:', error);
    return NextResponse.json(
      { message: 'Internal server error' },
      { status: 500 }
    );
  }
}
