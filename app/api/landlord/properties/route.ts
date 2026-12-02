import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { backendClient, safeDeleteEdgeStoreFiles } from "@/lib/edgestore-server";
import {
  getLandlordProperties,
  getLandlordPropertiesMinimal,
  createProperty,
  updateProperty,
  deleteProperty,
  updateListingStatus,
} from "@/services/landlord/properties";
import { requireLandlord } from "@/lib/landlord";
import { cache, invalidateListingCaches } from "@/lib/redis";
import { hasPermission } from "@/lib/rbac";
import { getCurrentUser } from "@/services/user";
import { getPostHogClient } from "@/lib/posthog-server";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
  getIdempotencyKeyFromRequest,
  acquireSingleFlightLock,
  releaseSingleFlightLock,
} from "@/lib/payments/idempotency";

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    const permitted = await hasPermission(user.id, "VIEW_PROPERTIES");
    if (!permitted) return NextResponse.json({ success: false, error: 'Forbidden: Missing VIEW_PROPERTIES' }, { status: 403 });

    const searchParams = request.nextUrl.searchParams;
    const cursor = searchParams.get("cursor") || undefined;
    const all = searchParams.get("all") === "true";

    if (all) {
      const minimalProperties = await getLandlordPropertiesMinimal();
      return NextResponse.json({
        success: true,
        data: minimalProperties,
      });
    }

    // Create cache key scoped to current authenticated landlord
    const cacheKey = cursor ? `landlord:properties:${user.id}:${cursor}` : `landlord:properties:${user.id}`;

    // Try to get from cache first
    const cachedData = await cache.get(cacheKey);
    if (cachedData) {
      return NextResponse.json(cachedData);
    }

    const result = await getLandlordProperties({ cursor });

    const response = {
      success: true,
      data: result,
    };

    // Cache the response for 15 minutes
    await cache.set(cacheKey, response, 900);
    return NextResponse.json(response);
  } catch (error) {
    console.error("Error fetching properties:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Failed to fetch properties",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  let idemStorageKey: string | null = null;
  let createLockKey: string | null = null;
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    const permitted = await hasPermission(user.id, "CREATE_PROPERTY");
    if (!permitted) return NextResponse.json({ success: false, error: 'Forbidden: Missing CREATE_PROPERTY' }, { status: 403 });

    const reqIdemKey = getIdempotencyKeyFromRequest(request);
    if (reqIdemKey) {
      const claim = await claimIdempotencyKey(`property:create:${user.id}`, reqIdemKey);
      if (claim.status === "REPLAY") {
        return NextResponse.json(claim.body, { status: claim.httpStatus });
      }
      if (claim.status === "IN_PROGRESS") {
        return NextResponse.json({ success: false, error: "Property creation is already in progress." }, { status: 409 });
      }
      idemStorageKey = claim.storageKey;
    }

    createLockKey = `lock:property:create:${user.id}`;
    const lockAcquired = await acquireSingleFlightLock(createLockKey, 25);
    if (!lockAcquired) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ success: false, error: "A property submission is already being processed." }, { status: 409 });
    }

    const data = await request.json();

    const result = await createProperty(data);

    if (result.success) {
      const responsePayload = {
        success: true,
        data: result.data,
      };
      if (idemStorageKey) {
        await completeIdempotencyKey(idemStorageKey, 200, responsePayload);
      }

      await invalidateListingCaches({
        listingId: (result.data as any)?.id,
        landlordId: user.id
      });

      try {
        const posthog = getPostHogClient();
        posthog.capture({
          distinctId: user.id,
          event: "listing_created",
          properties: {
            listing_id: (result.data as any)?.id,
            listing_title: (result.data as any)?.title,
          },
        });
        await posthog.flush();
      } catch (phErr) {
        console.error("PostHog listing_created capture failed:", phErr);
      }

      return NextResponse.json(responsePayload);
    } else {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        {
          success: false,
          error: result.error,
        },
        { status: 400 }
      );
    }
  } catch (error) {
    if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
    console.error("Error creating property:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Failed to create property",
      },
      { status: 500 }
    );
  } finally {
    if (createLockKey) await releaseSingleFlightLock(createLockKey);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    const permitted = await hasPermission(user.id, "UPDATE_PROPERTY");
    if (!permitted) return NextResponse.json({ success: false, error: 'Forbidden: Missing UPDATE_PROPERTY' }, { status: 403 });

    const { searchParams } = new URL(request.url);
    const propertyId = searchParams.get("id");

    if (!propertyId) {
      return NextResponse.json(
        {
          success: false,
          error: "Property ID is required",
        },
        { status: 400 }
      );
    }

    const data = await request.json();

    const result = await updateProperty(propertyId, data);

    if (result.success) {
      // Invalidate property and public search caches comprehensively
      await invalidateListingCaches({
        listingId: propertyId,
        landlordId: user.id
      });

      return NextResponse.json({
        success: true,
        data: result.data,
      });
    } else {
      return NextResponse.json(
        {
          success: false,
          error: result.error,
        },
        { status: 400 }
      );
    }
  } catch (error) {
    console.error("Error updating property:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Failed to update property",
      },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    const permitted = await hasPermission(user.id, "UPDATE_PROPERTY");
    if (!permitted) return NextResponse.json({ success: false, error: 'Forbidden: Missing UPDATE_PROPERTY' }, { status: 403 });

    const { searchParams } = new URL(request.url);
    const propertyId = searchParams.get("id");
    const action = (searchParams.get("action") || (searchParams.get("permanent") === "true" ? "purge" : "archive")).toLowerCase();

    if (!propertyId) {
      return NextResponse.json({ success: false, error: "Property ID is required" }, { status: 400 });
    }

    const deleteLockKey = `lock:property:delete:${propertyId}`;
    const lockAcquired = await acquireSingleFlightLock(deleteLockKey, 20);
    if (!lockAcquired) {
      return NextResponse.json({ success: false, error: "This property action is already being processed." }, { status: 409 });
    }

    try {
    // 1. Fetch the listing with all nested images (ListingImages and RoomImages)
    const listing = await db.listing.findFirst({
      where: { 
        id: propertyId,
        userId: user.id 
      },
      include: {
        images: true,
        rooms: {
          include: {
            images: true
          }
        }
      }
    });

    if (!listing) {
      return NextResponse.json({ success: false, error: "Property not found or unauthorized" }, { status: 404 });
    }

    // Guard: Prevent deletion if there are active checked-in or reserved stays
    const activeStay = await db.reservation.findFirst({
      where: {
        listingId: propertyId,
        status: { in: ["RESERVED", "CHECKED_IN"] }
      }
    });

    if (activeStay) {
      return NextResponse.json({
        success: false,
        error: "Cannot delete a property with active or confirmed guest stays. Please complete or cancel all bookings first."
      }, { status: 400 });
    }

    // 2. Explicit Action Separation:
    // Default / ?action=archive is IDEMPOTENT and can NEVER accidentally hard-delete on double-click!
    if (action !== "purge") {
      if (!listing.isArchived) {
        await db.listing.update({
          where: { id: propertyId },
          data: { isArchived: true, status: "UNPUBLISHED" }
        });
        await invalidateListingCaches({
          listingId: propertyId,
          landlordId: user.id
        });
      }
      return NextResponse.json({ success: true, message: "Property moved to archive." });
    }

    // 3. Explicit Permanent Purge (?action=purge) — only allowed for already-archived properties
    if (!listing.isArchived) {
      return NextResponse.json(
        { success: false, error: "Please archive the property before permanently deleting it." },
        { status: 400 }
      );
    }

    // Gather all Public Images (Gallery + Thumbnail)
    const listingImageUrls = listing.images.map((img: any) => img.url);
    if (listing.imageSrc) listingImageUrls.push(listing.imageSrc);
    
    // Gather all Room Images
    const roomImageUrls = listing.rooms.flatMap((room: any) => room.images.map((img: any) => img.url));
    const publicFileUrls = [...new Set([...listingImageUrls, ...roomImageUrls])].filter(Boolean);

    // Gather all Identity Documents (Legal)
    const businessInfo = (listing as any).businessInfo;
    const documentUrls: string[] = [];
    if (businessInfo?.documents) {
      Object.values(businessInfo.documents).forEach((url: any) => {
        if (typeof url === 'string' && url.startsWith('http')) {
          documentUrls.push(url);
        }
      });
    }

    // Wipe Public Files & Identity Docs from EdgeStore safely
    await Promise.allSettled([
      safeDeleteEdgeStoreFiles('publicFiles', publicFileUrls),
      safeDeleteEdgeStoreFiles('identityDocs', documentUrls)
    ]);

    // Finally, drop the record (Cascade will handle sub-records in DB)
    await db.listing.delete({
      where: { id: propertyId }
    });

    // Invalidate caches comprehensively
    await invalidateListingCaches({
      listingId: propertyId,
      landlordId: user.id
    });

    return NextResponse.json({
      success: true,
      message: "Property and all associated images purged permanently."
    });
    } finally {
      await releaseSingleFlightLock(deleteLockKey);
    }
  } catch (error) {
    console.error("Error deleting property:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Failed to delete property",
      },
      { status: 500 }
    );
  }
}
