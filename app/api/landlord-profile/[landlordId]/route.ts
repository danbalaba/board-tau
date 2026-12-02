import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ landlordId: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const { landlordId } = await params;

    const landlord = await db.user.findUnique({
      where: { id: landlordId },
      select: {
        id: true,
        name: true,
        image: true,
        email: true,
        emailVerified: true,
        phoneNumber: true,
        bio: true,
        createdAt: true,
        role: true,
        listings: {
          where: {
            status: "APPROVED",
          },
          select: {
            id: true,
            title: true,
            imageSrc: true,
            images: { take: 1, select: { url: true } },
            propertyType: {
              select: {
                name: true,
              },
            },
            location: true,
            _count: {
              select: {
                reviews: true,
              }
            }
          }
        }
      }
    });

    if (!landlord) {
      return NextResponse.json({ success: false, error: "Landlord not found" }, { status: 404 });
    }

    // Prevent non-landlord PII enumeration (regular students' emails/phones must never be exposed here)
    const isHostRole =
      landlord.role === "LANDLORD" ||
      landlord.role === "ADMIN" ||
      landlord.role === "SUPER_ADMIN";

    if (!isHostRole && landlord.listings.length === 0) {
      return NextResponse.json({ success: false, error: "Landlord not found" }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      data: landlord,
    });
  } catch (error) {
    console.error("Error fetching landlord profile:", error);
    return NextResponse.json(
      { success: false, error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
