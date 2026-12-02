import { NextResponse } from "next/server";
import { getCurrentUser } from "@/services/user";
import { db } from "@/lib/db";
import redis, { cache } from "@/lib/redis";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ reviewId: string }> }
) {
  let lockKey: string | null = null;
  try {
    const currentUser = await getCurrentUser();
    const { reviewId } = await params;

    if (!currentUser) {
      return new NextResponse("Unauthorized", { status: 401 });
    }

    if (!reviewId || typeof reviewId !== "string") {
      return new NextResponse("Invalid ID", { status: 400 });
    }

    // Single-flight Redis lock prevents concurrent double-clicks from duplicating or losing likes
    lockKey = `lock:review_like:${reviewId}:${currentUser.id}`;
    try {
      const acquired = await redis.set(lockKey, "1", { nx: true, ex: 3 });
      if (!acquired) {
        return new NextResponse("Too many concurrent like requests", { status: 429 });
      }
    } catch {
      lockKey = null;
    }

    const review = await db.review.findUnique({
      where: {
        id: reviewId,
      },
    });

    if (!review) {
      return new NextResponse("Review not found", { status: 404 });
    }

    const existingSet = new Set<string>(((review as any).likedIds || []) as string[]);
    if (existingSet.has(currentUser.id)) {
      existingSet.delete(currentUser.id);
    } else {
      existingSet.add(currentUser.id);
    }
    const likedIds = Array.from(existingSet);

    const updatedReview = await db.review.update({
      where: {
        id: reviewId,
      },
      data: {
        likedIds,
      } as any,
    });

    // ⚡ INVALIDATE CACHE: Clear the listing cache so the fresh reviews are fetched on reload
    if (review.listingId) {
      await cache.del(`listing:id:${review.listingId}`);
    }

    return NextResponse.json(updatedReview);
  } catch (error: any) {
    console.error("REVIEW_LIKE_ERROR", error);
    return new NextResponse("Internal Error", { status: 500 });
  } finally {
    if (lockKey) {
      await redis.del(lockKey).catch(() => {});
    }
  }
}
