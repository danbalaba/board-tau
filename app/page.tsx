import React, { FC, Suspense } from "react";
import HeroSection from "@/components/home/HeroSection";
import Categories from "@/components/navbar/Categories";
import ClearFiltersBanner from "@/components/navbar/ClearFiltersBanner";
import HomeListingsContainer from "@/components/listings/HomeListingsContainer";
import { ListingSkeleton } from "@/components/listings/ListingCard";
import { getListings } from "@/services/user/listings";

// True 5-minute Edge ISR: no cookies/session/searchParams read in Server Component,
// so Vercel Edge CDN serves cached HTML at 0.00s Fluid Active CPU.
export const revalidate = 300;

const ListingsGridFallback = () => (
  <section className="main-container pt-4 md:pt-6 grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-4 lg:gap-8 xl:gap-6">
    {Array.from({ length: 12 }).map((_, i) => (
      <ListingSkeleton key={i} />
    ))}
  </section>
);

const Home: FC = async () => {
  let initialListings: any[] = [];
  let initialNextCursor: string | undefined = undefined;

  try {
    const result = await getListings();
    initialListings = result?.listings ?? [];
    initialNextCursor = result?.nextCursor || undefined;
  } catch (error) {
    console.error("Error fetching default home listings:", error);
  }

  return (
    <>
      <HeroSection />

      <section className="container mx-auto px-4 mt-8 mb-6">
        <Categories />
      </section>

      <ClearFiltersBanner />

      <Suspense fallback={<ListingsGridFallback />}>
        <HomeListingsContainer
          initialListings={initialListings}
          initialNextCursor={initialNextCursor}
        />
      </Suspense>
    </>
  );
};

export default Home;
