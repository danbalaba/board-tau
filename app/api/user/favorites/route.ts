import { NextResponse } from "next/server";
import { getFavorites } from "@/services/user/favorites";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const favoriteIds = await getFavorites();
    return NextResponse.json(
      { favoriteIds: Array.isArray(favoriteIds) ? favoriteIds : [] },
      {
        headers: {
          "Cache-Control": "private, no-store",
        },
      }
    );
  } catch (error) {
    console.error("[USER_FAVORITES_GET]", error);
    return NextResponse.json(
      { favoriteIds: [] },
      { status: 500 }
    );
  }
}
