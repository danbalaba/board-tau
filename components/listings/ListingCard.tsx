"use client";

import React from "react";
import Link from "next/link";
import { format } from "date-fns";
import { motion, AnimatePresence } from "framer-motion";
import { Listing } from "@prisma/client";
import { Star, MapPin, DoorOpen, Sparkles, CheckCircle, Flame, AlertTriangle } from "lucide-react";

import HeartButton from "../favorites/HeartButton";
import SafeImage from "../common/SafeImage";
import { formatPrice, calculateAverageRating, getListingUrl } from "@/utils/helper";
import ListingMenu from "./ListingMenu";
import { usePathname } from "next/navigation";
import { useCompareStore } from "@/hooks/use-compare-store";
import { CheckSquare, Square, ChevronLeft, ChevronRight, Home } from "lucide-react";
import { getDynamicIcon } from "@/lib/iconResolver";
import { useResponsiveToast } from "@/components/common/ResponsiveToast";
import HelpTooltip from "@/components/common/HelpTooltip";

let lastToastTime = 0;

interface ListingCardProps {
  data: Listing;
  reservation?: {
    id: string;
    startDate: Date;
    endDate: Date;
    totalPrice: number;
  };
  hasFavorited: boolean;
  priority?: boolean; // LCP Optimization for top images
  matchScore?: number; // New: optional AI match score
  aiHighlight?: string; // New: optional AI reasoning text
  isHighlighted?: boolean; // New: for visual focus/notifications
  onClickOverride?: (e: React.MouseEvent) => void; // New: override default Link behavior
}

const ListingCard: React.FC<ListingCardProps> = ({
  data,
  reservation,
  hasFavorited,
  priority = false,
  matchScore,
  aiHighlight,
  isHighlighted,
  onClickOverride
}) => {
  const pathname = usePathname();
  const { selectedListingIds, addListing, removeListing } = useCompareStore();
  const toast = useResponsiveToast();
  
  const price = reservation ? reservation.totalPrice : data?.price;

  const [isHeld, setIsHeld] = React.useState(false);
  const holdTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);

  const handleHoldStart = () => {
    if (typeof window !== 'undefined' && window.matchMedia("(pointer: coarse)").matches) {
      if (holdTimeoutRef.current) clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = setTimeout(() => {
        setIsHeld(true);
      }, 500);

      // Global listeners to ensure hold ends even if children (like Swiper) stop propagation
      const endHold = () => {
        if (holdTimeoutRef.current) clearTimeout(holdTimeoutRef.current);
        setIsHeld(false);
        window.removeEventListener('touchend', endHold);
        window.removeEventListener('touchcancel', endHold);
        window.removeEventListener('touchmove', endHold);
      };

      window.addEventListener('touchend', endHold);
      window.addEventListener('touchcancel', endHold);
      window.addEventListener('touchmove', endHold);
    }
  };

  const handleHoldEnd = () => {
    if (holdTimeoutRef.current) clearTimeout(holdTimeoutRef.current);
    setIsHeld(false);
  };

  let reservationDate: string | undefined;
  if (reservation) {
    const start = new Date(reservation.startDate);
    const end = new Date(reservation.endDate);
    reservationDate = `${format(start, "PP")} - ${format(end, "PP")}`;
  }

  // Rating calculation (Shared utility)
  const reviewsArray: any[] = (data as any).reviews || [];
  const reviewCount = reviewsArray.length || (data as any).reviewCount || 0;
  const rawRating = (data as any).rating;
  const rating = reviewCount > 0 ? calculateAverageRating(reviewsArray, rawRating) : null;
  const hasRating = reviewCount > 0 && rating != null && rating > 0;

  // Available rooms computation
  const rooms: any[] = (data as any).rooms || [];
  const availableRooms = rooms.filter(
    (r) => r.status === "AVAILABLE" && r.availableSlots > 0
  ).length;
  const totalRooms = rooms.length;
  const hasRooms = totalRooms > 0;



  // Smart Badges Logic
  const isNew =
    data.createdAt &&
    (Date.now() - new Date(data.createdAt).getTime()) / (1000 * 60 * 60 * 24) < 7;

  const isTopRated = hasRating && Number(rating) >= 4.8;
  const isVerified = (data as any).user?.isVerifiedLandlord;
  const isPopular = reviewCount >= 10;

  const displayScore = React.useMemo(() => {
    if (matchScore) return matchScore;
    if (!data.id) return 92;
    let hash = 0;
    for (let i = 0; i < data.id.length; i++) {
      hash = (hash << 5) - hash + data.id.charCodeAt(i);
      hash |= 0;
    }
    return 85 + (Math.abs(hash) % 14);
  }, [matchScore, data.id]);
  
  // Resolve Property Type from Database Relation
  const propType = (data as any).propertyType;
  const PropertyIcon = getDynamicIcon(propType?.icon, Home);
  
  // Smart image selection helper
  const getImageUrl = (img: any) => {
    if (!img) return null;
    if (typeof img === 'string') return img;
    if (typeof img.url === 'string') return img.url;
    if (typeof img.imageUrl === 'string') return img.imageUrl;
    if (typeof img.getUrl === 'function') return img.getUrl();
    if (typeof img.imageSrc === 'string') return img.imageSrc;
    if (typeof img.src === 'string') return img.src;
    return null;
  };

  // Find the best available image source
  const displayImage = React.useMemo(() => {
    // 1. Try primary imageSrc
    if (data.imageSrc) return getImageUrl(data.imageSrc);
    
    // 2. Try gallery images
    const galleryImages = (data as any).images || [];
    if (galleryImages.length > 0) return getImageUrl(galleryImages[0]);
    
    // 3. Try room images
    if (rooms.length > 0 && rooms[0].images?.length > 0) {
      return getImageUrl(rooms[0].images[0]);
    }

    return null;
  }, [data, rooms]);

  const allImages = React.useMemo(() => {
    let images: string[] = [];
    if (data.imageSrc) images.push(getImageUrl(data.imageSrc));
    
    const galleryImages = (data as any).images || [];
    if (galleryImages.length > 0) {
      const gUrls = galleryImages.map(getImageUrl).filter(Boolean);
      images = [...images, ...gUrls];
    }
    
    // Deduplicate
    return Array.from(new Set(images));
  }, [data]);

  const isCompareMode = pathname === "/favorites";
  const isSelectedForCompare = selectedListingIds.includes(data.id);
  const [isLimitError, setIsLimitError] = React.useState(false);
  const [activeSlide, setActiveSlide] = React.useState(0);

  const safeSlideIndex = allImages.length > 0 ? activeSlide % allImages.length : 0;

  const handlePrevSlide = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (allImages.length <= 1) return;
    setActiveSlide((prev) => (prev - 1 + allImages.length) % allImages.length);
  };

  const handleNextSlide = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (allImages.length <= 1) return;
    setActiveSlide((prev) => (prev + 1) % allImages.length);
  };

  const handleCompareClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isSelectedForCompare) {
      removeListing(data.id);
    } else {
      if (selectedListingIds.length >= 3) {
        setIsLimitError(true);
        setTimeout(() => setIsLimitError(false), 1500);
        toast.warning(
          { title: "Comparison Limit Reached", description: "You can compare up to 3 listings at once. Please unselect a listing first." },
          { id: "compare-limit" }
        );
        return;
      }
      addListing(data.id);
    }
  };

  const CardWrapper = onClickOverride ? 'div' : Link;
  const wrapperProps = onClickOverride 
    ? { onClick: onClickOverride, className: "block h-full cursor-pointer" }
    : { href: getListingUrl(data.id, data.title), className: "block h-full cursor-pointer", prefetch: false };

  return (
    <div className="relative group/card h-full z-10 hover:z-30">
      <CardWrapper {...wrapperProps as any}>
        <motion.div
          onTouchStart={handleHoldStart}
          onTouchEnd={handleHoldEnd}
          onTouchMove={handleHoldEnd}
          onTouchCancel={handleHoldEnd}
          onContextMenu={(e) => {
            if (typeof window !== 'undefined' && window.matchMedia("(pointer: coarse)").matches) {
              e.preventDefault();
            }
          }}
          className={`flex flex-col gap-0 w-full h-full p-2 md:p-2.5 bg-white dark:bg-slate-800/80 border rounded-[1.5rem] md:rounded-[2rem] md:group-hover/card:bg-primary/5 md:dark:group-hover/card:bg-slate-800 md:group-hover/card:border-primary/30 md:group-hover/card:shadow-2xl md:group-hover/card:shadow-primary/5 transition-all duration-300 ${
            isLimitError
              ? 'border-rose-500 ring-4 ring-rose-500/40 shadow-xl shadow-rose-500/20 bg-rose-500/5 dark:bg-rose-950/30 z-40'
              : isHeld 
                ? 'border-primary/50 shadow-2xl shadow-primary/30 bg-primary/5 dark:bg-slate-800/95 z-40' 
                : 'border-slate-200 dark:border-slate-700/50'
          }`}
          initial={{ opacity: 0, y: 15 }}
          animate={isLimitError ? {
            opacity: 1,
            y: 0,
            scale: 1,
            x: [-8, 8, -6, 6, -4, 4, -2, 2, 0]
          } : isHighlighted && !isHeld ? { 
            opacity: 1,
            y: 0,
            scale: [1, 1.015, 1],
            boxShadow: [
              "0 0 0 0px rgba(16, 185, 129, 0)",
              "0 0 0 8px rgba(16, 185, 129, 0.4)",
              "0 0 0 0px rgba(16, 185, 129, 0)"
            ]
          } : { opacity: 1, y: 0, scale: isHeld ? 1.02 : 1 }}
          whileHover={{ y: -8 }}
          transition={{ 
            x: { duration: 0.45, ease: "easeInOut" },
            opacity: { duration: 0.3 },
            y: { duration: 0.3, type: "spring", stiffness: 300, damping: 20 },
            scale: { 
              duration: isHighlighted && !isHeld ? 2 : 0.2, 
              repeat: isHighlighted && !isHeld ? Infinity : 0, 
              ease: "easeInOut",
              repeatDelay: isHighlighted && !isHeld ? 1 : 0
            },
            boxShadow: isHighlighted && !isHeld ? { 
              duration: 2, 
              repeat: Infinity, 
              ease: "easeInOut",
              repeatDelay: 1
            } : { duration: 0.2 }
          }}
        >
          {/* ── Image Container (Screenshot Layout) ── */}
          <div className="relative overflow-hidden rounded-[1.5rem] aspect-[5/4] bg-slate-100 dark:bg-slate-900 shadow-inner group/swiper">
            {/* Single Centered Limit Error Overlay Banner */}
            <AnimatePresence>
              {isLimitError && (
                <motion.div
                  initial={{ opacity: 0, y: -8, scale: 0.9, x: "-50%" }}
                  animate={{ opacity: 1, y: 0, scale: 1, x: "-50%" }}
                  exit={{ opacity: 0, y: -8, scale: 0.9, x: "-50%" }}
                  className="absolute top-3 left-1/2 z-50 bg-rose-600/95 text-white font-black text-[11px] uppercase tracking-wider py-1.5 px-3.5 rounded-full shadow-2xl border border-rose-400 flex items-center justify-center gap-1.5 whitespace-nowrap pointer-events-none"
                >
                  <AlertTriangle size={14} className="animate-pulse shrink-0 text-amber-300" />
                  <span>Max 3 Selected!</span>
                </motion.div>
              )}
            </AnimatePresence>
            {allImages.length > 1 ? (
              <div className="relative w-full h-full">
                <SafeImage
                  src={allImages[safeSlideIndex]}
                  priority={priority && safeSlideIndex === 0}
                  alt={`${data.title} - Boarding House near TAU Camiling Tarlac (Photo ${safeSlideIndex + 1})`}
                />

                {/* Lightweight Nav Buttons */}
                <button
                  type="button"
                  aria-label="Previous photo"
                  className="absolute left-2 top-1/2 -translate-y-1/2 z-[60] w-7 h-7 bg-white/95 dark:bg-slate-800/95 border border-slate-200/70 dark:border-slate-700/70 text-slate-800 dark:text-slate-100 rounded-full flex items-center justify-center shadow-md cursor-pointer opacity-100 sm:opacity-0 sm:group-hover/swiper:opacity-100 transition-all hover:scale-110 hover:bg-white dark:hover:bg-slate-700"
                  onClick={handlePrevSlide}
                >
                  <ChevronLeft size={16} className="text-slate-800 dark:text-slate-100 -ml-0.5" />
                </button>
                <button
                  type="button"
                  aria-label="Next photo"
                  className="absolute right-2 top-1/2 -translate-y-1/2 z-[60] w-7 h-7 bg-white/95 dark:bg-slate-800/95 border border-slate-200/70 dark:border-slate-700/70 text-slate-800 dark:text-slate-100 rounded-full flex items-center justify-center shadow-md cursor-pointer opacity-100 sm:opacity-0 sm:group-hover/swiper:opacity-100 transition-all hover:scale-110 hover:bg-white dark:hover:bg-slate-700"
                  onClick={handleNextSlide}
                >
                  <ChevronRight size={16} className="text-slate-800 dark:text-slate-100 -mr-0.5" />
                </button>

                {/* Lightweight Pagination Dots */}
                <div className="absolute bottom-2.5 right-3 z-20 flex items-center gap-1 pointer-events-auto">
                  {allImages.slice(0, 5).map((_, idx) => {
                    const isActive = idx === safeSlideIndex || (idx === 4 && safeSlideIndex >= 4);
                    return (
                      <button
                        key={idx}
                        type="button"
                        aria-label={`View photo ${idx + 1}`}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setActiveSlide(idx);
                        }}
                        className={`h-1.5 rounded-full transition-all ${
                          isActive ? "w-3.5 bg-white shadow-sm" : "w-1.5 bg-white/60 hover:bg-white/90"
                        }`}
                      />
                    );
                  })}
                </div>
              </div>
            ) : (
              <SafeImage
                src={displayImage}
                priority={priority}
                alt={`${data.title} - Boarding House near TAU Camiling Tarlac`}
              />
            )}

            <div className="absolute top-3 left-3 z-20 flex flex-col gap-1">
              {isNew && (
                <div className="bg-primary/95 text-white px-2 py-0.5 rounded-md shadow-lg text-[8px] font-black uppercase tracking-wider w-fit flex items-center gap-1 border border-white/20">
                  <Sparkles size={8} />
                  NEW
                </div>
              )}
              {isTopRated && (
                <div className="bg-amber-500/95 text-white px-2 py-0.5 rounded-md shadow-lg text-[8px] font-black uppercase tracking-wider w-fit flex items-center gap-1 border border-white/20">
                  <Star size={8} className="fill-white" />
                  TOP RATED
                </div>
              )}
              {isVerified && (
                <div className="bg-blue-500/95 text-white px-2 py-0.5 rounded-md shadow-lg text-[8px] font-black uppercase tracking-wider w-fit flex items-center gap-1 border border-white/20">
                  <CheckCircle size={8} />
                  VERIFIED
                </div>
              )}
              {isPopular && (
                <div className="bg-rose-500/95 text-white px-2 py-0.5 rounded-md shadow-lg text-[8px] font-black uppercase tracking-wider w-fit flex items-center gap-1 border border-white/20">
                  <Flame size={8} />
                  POPULAR
                </div>
              )}
            </div>

            {/* Top Right Actions */}
            <div className="absolute top-3 right-3 z-30 flex items-center gap-2">
              <HeartButton
                listingId={data.id}
                hasFavorited={hasFavorited}
              />
              
              {/* Compare Button */}
              {isCompareMode && (
                <motion.button 
                  type="button"
                  onClick={handleCompareClick}
                  animate={isLimitError ? { x: [-4, 4, -3, 3, -1, 1, 0], scale: [1, 1.15, 1] } : {}}
                  transition={{ duration: 0.35 }}
                  className={`p-1.5 rounded-full transition-all flex items-center justify-center ${
                    isLimitError
                      ? "bg-rose-500 text-white shadow-lg shadow-rose-500/40 border border-rose-400 ring-4 ring-rose-500/30"
                      : isSelectedForCompare 
                        ? "bg-primary text-white shadow-lg border border-primary/50" 
                        : "bg-white/95 dark:bg-slate-800/95 hover:bg-white text-slate-600 dark:text-slate-300 shadow-sm border border-slate-200 dark:border-slate-700"
                  }`}
                  title={isSelectedForCompare ? "Remove from compare" : "Add to compare"}
                >
                  {isSelectedForCompare ? <CheckSquare size={16} /> : <Square size={16} />}
                </motion.button>
              )}
            </div>

            {/* Bottom Controls Overlay (Property Type + Price Stacked) */}
            <div className="absolute bottom-2 md:bottom-3 left-2 right-2 md:left-3 md:right-3 z-10 flex flex-col items-start gap-1 pointer-events-none">
              {/* Property Type Badge */}
              {propType?.name && (
                <div 
                  title={propType.name}
                  className="bg-white/95 dark:bg-slate-900/95 text-slate-800 dark:text-slate-200 px-2 py-0.5 md:px-2.5 md:py-1 rounded-md border border-slate-200/80 dark:border-slate-700/60 shadow-sm flex items-center gap-1.5 pointer-events-auto max-w-[95%]"
                >
                  <PropertyIcon size={12} className="text-primary shrink-0" />
                  <span className="text-[9px] md:text-[10px] font-extrabold uppercase tracking-wide truncate">
                    {propType.name}
                  </span>
                </div>
              )}

              {/* Price Pill */}
              <div className="bg-white/95 dark:bg-slate-900/95 text-slate-900 dark:text-white px-2 py-0.5 md:px-2.5 md:py-1 rounded-md border border-slate-200/80 dark:border-slate-700/60 shadow-sm flex items-center gap-1 font-black text-[9.5px] md:text-xs pointer-events-auto">
                {!reservation && !(propType?.isFlatRate) && (
                  <span className="text-[8px] md:text-[9px] text-slate-500 font-bold uppercase tracking-tight">From</span>
                )}
                <span className="text-primary font-black">₱</span>
                <span className="font-black">{formatPrice(price)}</span>
                {!reservation && <span className="text-[7.5px] md:text-[8.5px] text-slate-500 dark:text-slate-400 font-normal">/mo</span>}
              </div>
            </div>
          </div>

          {/* ── Info Section (Screenshot Style) ── */}
          <div className="pt-4 pb-1 px-2 flex flex-col gap-1.5">
            <div className="flex justify-between items-center">
              <h3 className="font-extrabold text-[12px] md:text-[14px] text-slate-900 dark:text-slate-50 uppercase tracking-wide line-clamp-1">
                {data?.title}
              </h3>
              {hasRating ? (
                <div className="flex items-center gap-1 shrink-0 bg-slate-100 dark:bg-slate-700/50 px-1.5 py-0.5 rounded-md border border-slate-200 dark:border-slate-600/50">
                  <Star size={10} className="fill-amber-400 text-amber-400" />
                  <span className="text-[11px] font-bold text-slate-700 dark:text-slate-300">
                    {Number(rating).toFixed(1)}
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-1 shrink-0 bg-amber-50 dark:bg-amber-500/10 px-1.5 py-0.5 rounded-md border border-amber-200/60 dark:border-amber-500/20">
                  <Star size={10} className="fill-amber-400 text-amber-400" />
                  <span className="text-[10px] font-black text-amber-700 dark:text-amber-400 uppercase tracking-tight">
                    New
                  </span>
                </div>
              )}
            </div>

            {/* Location & Availability */}
            <div className="flex items-center gap-2 md:gap-3">
              <div className="flex items-center gap-1 text-[9px] md:text-[11px] text-slate-500 dark:text-slate-400">
                <MapPin size={10} className="text-slate-400 md:w-[11px] md:h-[11px]" />
                <span className="truncate">{data?.region}</span>
              </div>
              <div className="flex items-center gap-1 text-[9px] md:text-[11px] font-bold shrink-0">
                <DoorOpen size={10} className={availableRooms > 0 ? "text-primary md:w-[11px] md:h-[11px]" : "text-slate-500 md:w-[11px] md:h-[11px]"} />
                <span className={availableRooms > 0 ? "text-primary dark:text-primary" : "text-slate-500"}>
                  {availableRooms > 0 ? `${availableRooms} Units` : "No Units"}
                </span>
              </div>
            </div>

            {/* AI Reasoning (Subtle & Themed) */}
            {aiHighlight ? (
              <HelpTooltip text={aiHighlight} forceVisible={isHeld}>
                <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400 font-medium line-clamp-1 italic text-left w-full cursor-help">
                  ✨ "{aiHighlight}"
                </p>
              </HelpTooltip>
            ) : (
              <HelpTooltip text={data.description || "Premium choice in " + data.region} forceVisible={isHeld}>
                <p className="mt-1 text-[10px] text-slate-400 dark:text-slate-500 line-clamp-1 italic text-left w-full cursor-help">
                  {data.description || "Premium choice in " + data.region}
                </p>
              </HelpTooltip>
            )}
          </div>
        </motion.div>
      </CardWrapper>
    </div>


  );
};


export default ListingCard;

import Skeleton from "react-loading-skeleton";
import "react-loading-skeleton/dist/skeleton.css";

export function ListingSkeleton() {
  return (
    <div className="col-span-1 group/card p-1 sm:p-2 sm:hover:bg-slate-50 sm:dark:hover:bg-slate-800/50 rounded-[2rem] transition-colors relative z-10 hover:z-30">
      <div className="flex flex-col gap-0 w-full animate-pulse-slow">
        <div className="aspect-[5/4] rounded-[1.25rem] overflow-hidden mb-4">
          <Skeleton height="100%" width="100%" containerClassName="block h-full" borderRadius="1.25rem" />
        </div>
        <div className="px-2 flex flex-col gap-2">
          <Skeleton height={20} width="70%" />
          <Skeleton height={12} width="40%" />
          <Skeleton height={40} width="100%" borderRadius="0.5rem" />
        </div>
      </div>
    </div>
  );
}
