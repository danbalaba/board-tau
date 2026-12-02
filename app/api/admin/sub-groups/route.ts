import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cache } from "@/lib/redis";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const type = searchParams.get("type");

    let whereClause: any = { isActive: true };
    if (type && type !== "ALL") {
      whereClause.type = type;
    }

    const subGroups = await (db as any).attributeSubGroup.findMany({
      where: whereClause,
      orderBy: { displayOrder: "asc" },
    });

    return NextResponse.json({
      success: true,
      data: subGroups,
    });
  } catch (error: any) {
    console.error("GET /api/admin/sub-groups error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch sub-groups" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || (session.user.role !== "ADMIN" && session.user.role !== "SUPER_ADMIN")) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }
    if (session.user.role !== "SUPER_ADMIN") {
      const { hasPermission } = await import("@/lib/rbac");
      const permitted = await hasPermission(session.user.id, "CONFIGURE_SYSTEM");
      if (!permitted) {
        return NextResponse.json(
          { success: false, message: "Forbidden: Missing CONFIGURE_SYSTEM permission" },
          { status: 403 }
        );
      }
    }

    const body = await request.json();
    const { key, type, title, subtitle, tabLabel, displayOrder, isActive } = body;

    if (!key || !type || !tabLabel) {
      return NextResponse.json(
        { success: false, message: "Key, type, and tabLabel are required" },
        { status: 400 }
      );
    }

    const formattedKey = key.trim().toUpperCase().replace(/\s+/g, "_");

    const subGroup = await (db as any).attributeSubGroup.upsert({
      where: { key: formattedKey },
      update: {
        type,
        title: title ? title.trim() : `Step: ${tabLabel}`,
        subtitle: subtitle ? subtitle.trim() : `Select your ${tabLabel} preferences`,
        tabLabel: tabLabel.trim(),
        displayOrder: displayOrder ?? 99,
        isActive: isActive ?? true,
      },
      create: {
        key: formattedKey,
        type,
        title: title ? title.trim() : `Step: ${tabLabel}`,
        subtitle: subtitle ? subtitle.trim() : `Select your ${tabLabel} preferences`,
        tabLabel: tabLabel.trim(),
        displayOrder: displayOrder ?? 99,
        isActive: isActive ?? true,
      },
    });

    // Invalidate Upstash Redis taxonomy cache
    await cache.delPattern("taxonomy:*");

    // Audit Logging
    try {
      await db.adminActivityLog.create({
        data: {
          adminId: session.user.id,
          action: "CREATE_SUB_GROUP",
          entityType: "AttributeSubGroup",
          entityId: subGroup.id,
          details: JSON.stringify({
            key: subGroup.key,
            type: subGroup.type,
            tabLabel: subGroup.tabLabel,
            title: subGroup.title,
          }),
        },
      });
    } catch (logErr) {
      console.error("Audit log creation error in POST /api/admin/sub-groups:", logErr);
    }

    return NextResponse.json({
      success: true,
      data: subGroup,
      message: "Sub-group created successfully",
    });
  } catch (error: any) {
    console.error("POST /api/admin/sub-groups error:", error);
    return NextResponse.json(
      { success: false, message: error.message || "Failed to save sub-group" },
      { status: 500 }
    );
  }
}
