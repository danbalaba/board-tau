import { cache } from "react";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import { authOptions } from "@/lib/auth";
import { db } from "@/lib/db";

export type LandlordUser = {
  id: string;
  name: string | null;
  email: string | null;
  image: string | null;
  role: string;
  isVerifiedLandlord: boolean;
  landlordApprovedAt: Date | null;
  phoneNumber: string | null;
  bio: string | null;
  city: string | null;
  region: string | null;
};

/** Require landlord role; redirect if not authenticated or not a landlord. */
export const requireLandlord = cache(async (): Promise<LandlordUser> => {
  const session = await getServerSession(authOptions);
  const user = session?.user;

  if (!user?.id) {
    redirect("/");
  }

  const userFromDb = await db.user.findUnique({
    where: { id: user.id },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      role: true,
      isVerifiedLandlord: true,
      landlordApprovedAt: true,
      phoneNumber: true,
      bio: true,
      city: true,
      region: true,
    },
  });

  if (!userFromDb || userFromDb.role !== "LANDLORD" || !userFromDb.isVerifiedLandlord) {
    redirect("/");
  }

  return userFromDb as LandlordUser;
});

/** Check if user is a landlord (does not redirect). */
export const isLandlord = cache(async (): Promise<boolean> => {
  try {
    const session = await getServerSession(authOptions);
    const user = session?.user;

    if (!user?.id) {
      return false;
    }

    const userFromDb = await db.user.findUnique({
      where: { id: user.id },
      select: { role: true, isVerifiedLandlord: true },
    });

    return !!(userFromDb?.role === "LANDLORD" && userFromDb.isVerifiedLandlord);
  } catch {
    return false;
  }
});

/** Check if user has pending landlord application. */
export const hasPendingLandlordApplication = cache(async (): Promise<boolean> => {
  try {
    const session = await getServerSession(authOptions);
    const user = session?.user;

    if (!user?.id) {
      return false;
    }

    const userFromDb = await db.user.findUnique({
      where: { id: user.id },
      select: { role: true, isVerifiedLandlord: true, landlordApprovedAt: true },
    });

    return (
      userFromDb?.role === "USER" &&
      userFromDb.landlordApprovedAt === null &&
      userFromDb.isVerifiedLandlord === false
    );
  } catch {
    return false;
  }
});
