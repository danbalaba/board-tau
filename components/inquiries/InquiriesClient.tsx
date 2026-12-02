"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Heading from "@/components/common/Heading";
import InquiryCard from "@/components/inquiries/InquiryCard";
import InquiryDetailsModal from "@/components/inquiries/InquiryDetailsModal";
import Button from "@/components/common/Button";
import { 
  Search, 
  Filter, 
  ArrowUpDown, 
  Clock, 
  DollarSign, 
  Home, 
  MapPin, 
  AlertCircle, 
  FileText, 
  Calendar, 
  MoreHorizontal,
  Info,
  HeartPulse,
  Building2,
  Truck,
  GraduationCap,
  X,
  Check
} from "lucide-react";
import { cn } from "@/utils/helper";
import { motion, AnimatePresence } from "framer-motion";
import ModernSelect from "@/components/common/ModernSelect";
import ModernLoader from "@/components/common/ModernLoader";
import Modal from "@/components/modals/Modal";
import ConfirmModal from "@/components/common/ConfirmModal";
import { UserMobileFilterSheet } from "@/components/common/UserMobileFilterSheet";
import { useNotification, NotificationItem } from "@/context/NotificationContext";
import { CancellationStrikeWarningCard } from "@/components/common/CancellationStrikeWarningCard";
import { pusherClient } from "@/lib/pusher-client";

const containerVariants = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: {
      staggerChildren: 0.1
    }
  }
};

interface InquiryListing {
  id: string;
  title: string;
  imageSrc: string;
  location: any;
  region?: string;
  country?: string;
}

interface InquiryRoom {
  id: string;
  name: string;
  price: number;
  capacity: number;
  roomType: string;
  images: Array<{
    id: string;
    url: string;
  }>;
}

interface Inquiry {
  id: string;
  listingId: string;
  roomId: string;
  userId: string;
  moveInDate: string;
  checkOutDate: string;
  occupantsCount: number;
  role: string;
  contactMethod: string;
  message: string;
  status: string;
  paymentStatus: string;
  isApproved: boolean;
  reservationFee: number;
  isSoloBuyout?: boolean;
  createdAt: string;
  updatedAt: string;
  rejectionReason?: string;
  listing: InquiryListing;
  room: InquiryRoom;
}

interface InquiriesClientProps {
  initialInquiries: any[];
  currentUserId: string;
}

type StatusFilter = "all" | "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";

const statusOptions = [
  { value: "all", label: "All", color: "bg-gray-400" },
  { value: "PENDING", label: "Pending", color: "bg-amber-500" },
  { value: "APPROVED", label: "Approved", color: "bg-emerald-500" },
  { value: "REJECTED", label: "Rejected", color: "bg-rose-500" },
  { value: "CANCELLED", label: "Cancelled", color: "bg-gray-500" },
];

const sortOptions = [
  { value: "newest", label: "Newest", icon: <Clock size={16} /> },
  { value: "oldest", label: "Oldest", icon: <Clock size={16} className="opacity-50" /> },
  { value: "price-high", label: "Price: High", icon: <DollarSign size={16} /> },
  { value: "price-low", label: "Price: Low", icon: <DollarSign size={16} className="opacity-50" /> },
];

export default function InquiriesClient({ initialInquiries, currentUserId }: InquiriesClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { notifications, markAsRead } = useNotification();
  const [inquiries, setInquiries] = useState<Inquiry[]>(initialInquiries);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sortBy, setSortBy] = useState("newest");
  const [selectedInquiry, setSelectedInquiry] = useState<Inquiry | null>(null);
  const [showDetailsModal, setShowDetailsModal] = useState(false);
  const [isMounted, setIsMounted] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Cancellation state
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [showCancelReason, setShowCancelReason] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [inquiryToCancel, setInquiryToCancel] = useState<Inquiry | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [strikeStatus, setStrikeStatus] = useState<any>(null);
  const [isLoadingStrikeStatus, setIsLoadingStrikeStatus] = useState(false);
  const unreadNotifications = notifications.filter((n: NotificationItem) => !n.isRead && n.type?.toLowerCase() === "inquiry");
  const hasAutoOpened = useRef(false);

  // Real-time Pusher listener for status updates
  useEffect(() => {
    if (!currentUserId) return;

    const channelName = `private-user-${currentUserId}`;
    const channel = pusherClient.subscribe(channelName);

    const handleInquiryUpdated = (data: any) => {
      if (!data || !data.entityId) return;

      setInquiries((prev) => {
        const index = prev.findIndex((i) => i.id === data.entityId);
        if (index === -1) {
          if (data.payload && data.payload.id) {
            return [data.payload, ...prev];
          }
          return prev;
        }

        const updated = [...prev];
        updated[index] = {
          ...updated[index],
          status: data.status || updated[index].status,
          rejectionReason: data.payload?.rejectionReason || updated[index].rejectionReason,
          isApproved: data.status === "APPROVED" ? true : updated[index].isApproved,
          updatedAt: data.updatedAt || new Date().toISOString(),
          ...(data.payload || {}),
        };
        return updated;
      });

      setSelectedInquiry((prevSelected) => {
        if (prevSelected && prevSelected.id === data.entityId) {
          return {
            ...prevSelected,
            status: data.status || prevSelected.status,
            rejectionReason: data.payload?.rejectionReason || prevSelected.rejectionReason,
            isApproved: data.status === "APPROVED" ? true : prevSelected.isApproved,
            updatedAt: data.updatedAt || new Date().toISOString(),
            ...(data.payload || {}),
          };
        }
        return prevSelected;
      });
    };

    channel.bind("inquiry-updated", handleInquiryUpdated);

    return () => {
      channel.unbind("inquiry-updated", handleInquiryUpdated);
    };
  }, [currentUserId]);

  // Auto-open modal if ID is in URL
  useEffect(() => {
    const inquiryIdFromUrl = searchParams.get("id");
    if (inquiryIdFromUrl && !hasAutoOpened.current && inquiries.length > 0) {
      const match = inquiries.find(i => i.id === inquiryIdFromUrl);
      if (match) {
        setSelectedInquiry(match);
        setShowDetailsModal(true);
        hasAutoOpened.current = true;
      }
    }
  }, [searchParams, inquiries]);

  useEffect(() => {
    // Air-gap buffer (800ms) to ensure root dots loader is completely gone
    const timer = setTimeout(() => {
      setIsMounted(true);
      setIsLoading(true);

      const contentTimer = setTimeout(() => {
        setIsLoading(false);
      }, 1000); // Content load duration

      return () => clearTimeout(contentTimer);
    }, 800);

    return () => clearTimeout(timer);
  }, []);

  // Handle Loading state during filtering/sorting/searching
  useEffect(() => {
    if (!isMounted) return;

    setIsLoading(true);
    const timer = setTimeout(() => {
      setIsLoading(false);
    }, 600); // Quick sync feel

    return () => clearTimeout(timer);
  }, [searchQuery, statusFilter, sortBy, isMounted]);

  const fetchStrikeStatus = async () => {
    setIsLoadingStrikeStatus(true);
    try {
      const res = await fetch("/api/user/strike-status");
      if (res.ok) {
        const data = await res.json();
        setStrikeStatus(data);
      }
    } catch (err) {
      console.error("Error fetching strike status:", err);
    } finally {
      setIsLoadingStrikeStatus(false);
    }
  };

  const handleCancelClick = async (inquiry: Inquiry) => {
    setInquiryToCancel(inquiry);
    await fetchStrikeStatus();
    setShowCancelConfirm(true);
  };

  const handleConfirmCancel = () => {
    setShowCancelConfirm(false);
    setShowCancelReason(true);
  };

  const cancellingRef = useRef(false);

  const handleFinalCancel = async () => {
    if (!inquiryToCancel || cancellingRef.current) return;

    cancellingRef.current = true;
    setIsCancelling(true);
    setError(null);

    try {
      const response = await fetch(`/api/inquiries/${inquiryToCancel.id}/cancel`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: cancelReason || "No reason specified" }),
      });

      if (!response.ok) {
        throw new Error("Failed to cancel inquiry");
      }

      // Update local state
      setInquiries((prev) =>
        prev.map((inquiry) =>
          inquiry.id === inquiryToCancel.id ? { ...inquiry, status: "CANCELLED" } : inquiry
        )
      );
      
      setShowCancelConfirm(false);
      setShowCancelReason(false);
      setInquiryToCancel(null);
      setCancelReason("");
      setSelectedInquiry(null);
      router.refresh();
    } catch (err: any) {
      setError(err.message);
    } finally {
      cancellingRef.current = false;
      setIsCancelling(false);
    }
  };

  const filteredInquiries = useMemo(() => {
    let filtered = [...inquiries];

    // Filter by status
    if (statusFilter !== "all") {
      filtered = filtered.filter((inquiry) => inquiry.status === statusFilter);
    }

    // Filter by search query
    if (searchQuery) {
      const searchLower = searchQuery.toLowerCase();
      filtered = filtered.filter((inquiry) =>
        inquiry.room.name.toLowerCase().includes(searchLower) ||
        inquiry.listing.title.toLowerCase().includes(searchLower)
      );
    }

    // Apply sorting
    filtered.sort((a, b) => {
      if (sortBy === "newest") {
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      } else if (sortBy === "oldest") {
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      } else if (sortBy === "price-high") {
        return b.room.price - a.room.price;
      } else if (sortBy === "price-low") {
        return a.room.price - b.room.price;
      }
      return 0;
    });

    return filtered;
  }, [inquiries, statusFilter, searchQuery, sortBy]);

  if (!isMounted) return null;

  return (
    <div className="main-container min-h-[70vh] flex flex-col">
      <Heading
        title="My Inquiries"
        subtitle="Manage your boarding house inquiries"
        backBtn
      />

      {/* Search and Filter Bar - Responsive Layout */}
      <motion.div 
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-8 mb-10 flex flex-col md:flex-row items-center gap-4 bg-white/50 dark:bg-gray-800/50 p-4 rounded-2xl backdrop-blur-md border border-gray-100 dark:border-gray-700/50 shadow-sm relative z-20"
      >
        {/* Search & Mobile Filter Trigger */}
        <div className="flex items-center gap-2 w-full md:flex-[5]">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-4 top-1/2 transform -translate-y-1/2 text-gray-400" size={18} />
            <input
              type="text"
              placeholder="Search by room name or listing..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-12 pr-4 py-3 border border-transparent rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-primary/50 shadow-sm transition-all text-sm"
            />
          </div>

          {/* Mobile Filter Sheet Drawer */}
          <UserMobileFilterSheet
            activeFilterCount={(statusFilter !== "all" ? 1 : 0) + (sortBy !== "newest" ? 1 : 0)}
            onClearAll={() => {
              setStatusFilter("all");
              setSortBy("newest");
            }}
          >
            <div className="space-y-6">
              {/* Status Section */}
              <div className="space-y-2.5">
                <span className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                  <Filter size={14} className="text-primary" /> Status Filter
                </span>
                <div className="grid grid-cols-2 gap-2">
                  {statusOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setStatusFilter(opt.value as StatusFilter)}
                      className={cn(
                        "px-3.5 py-2.5 rounded-xl text-xs font-extrabold uppercase tracking-wider border transition-all flex items-center justify-between cursor-pointer",
                        statusFilter === opt.value
                          ? "bg-primary/10 text-primary border-primary/30 font-black shadow-xs"
                          : "bg-gray-50 dark:bg-gray-800/80 text-gray-700 dark:text-gray-300 border-gray-200/60 dark:border-gray-700/60 hover:bg-gray-100"
                      )}
                    >
                      <span>{opt.label}</span>
                      {statusFilter === opt.value && <Check size={14} strokeWidth={3} className="text-primary shrink-0" />}
                    </button>
                  ))}
                </div>
              </div>

              {/* Sort Section */}
              <div className="space-y-2.5">
                <span className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                  <ArrowUpDown size={14} className="text-primary" /> Sort Order
                </span>
                <div className="grid grid-cols-2 gap-2">
                  {sortOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setSortBy(opt.value)}
                      className={cn(
                        "px-3.5 py-2.5 rounded-xl text-xs font-extrabold uppercase tracking-wider border transition-all flex items-center justify-between cursor-pointer",
                        sortBy === opt.value
                          ? "bg-primary/10 text-primary border-primary/30 font-black shadow-xs"
                          : "bg-gray-50 dark:bg-gray-800/80 text-gray-700 dark:text-gray-300 border-gray-200/60 dark:border-gray-700/60 hover:bg-gray-100"
                      )}
                    >
                      <span>{opt.label}</span>
                      {sortBy === opt.value && <Check size={14} strokeWidth={3} className="text-primary shrink-0" />}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </UserMobileFilterSheet>
        </div>

        {/* Desktop Inline Filters */}
        <div className="hidden md:flex items-center gap-4">
          <ModernSelect
            instanceId="status-filter"
            options={statusOptions}
            value={statusFilter}
            onChange={(val) => setStatusFilter(val as StatusFilter)}
            icon={<Filter size={18} />}
            className="w-max min-w-[200px]"
          />

          <ModernSelect
            instanceId="sort-filter"
            options={sortOptions}
            value={sortBy}
            onChange={setSortBy}
            icon={<ArrowUpDown size={18} />}
            className="w-max min-w-[204px]"
          />
        </div>
      </motion.div>

      {isLoading ? (
        <div className="flex-1 flex items-center justify-center min-h-[400px]">
          <ModernLoader text="Loading inquiries..." mascotSrc="/assets/mascot/kerby-global-search.png" />
        </div>
      ) : (
        <>
          {/* Error Message */}
          {error && (
            <div className="mb-6 p-4 bg-red-100 dark:bg-red-900/20 text-red-800 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-800/50">
              {error}
            </div>
          )}

          {/* Inquiries Grid */}
          {filteredInquiries.length === 0 ? (
            <div className="text-center py-20 px-6 bg-gray-50/50 dark:bg-gray-900/20 rounded-[3rem] border-2 border-dashed border-gray-200 dark:border-gray-800">
              <div className="w-16 h-16 bg-white dark:bg-gray-800 rounded-2xl flex items-center justify-center mx-auto mb-6 shadow-sm border border-gray-100 dark:border-gray-700">
                <Search className="h-8 w-8 text-gray-300" />
              </div>
              <h3 className="text-xl font-black text-gray-900 dark:text-gray-100 mb-2">
                No Inquiries Found
              </h3>
              <p className="text-sm font-medium text-gray-500 dark:text-gray-400 mb-8 max-w-xs mx-auto">
                You haven't sent any inquiries yet. Start exploring boarding houses to find your perfect room.
              </p>
              <Button 
                onClick={() => router.push("/")}
                className="w-auto sm:w-max mx-auto rounded-xl px-10 py-3 text-[11px] font-black uppercase tracking-widest shadow-xl shadow-primary/20"
              >
                Explore Listings
              </Button>
            </div>
          ) : (
            <motion.div 
              variants={containerVariants}
              initial="hidden"
              animate="show"
              className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6"
            >
              {filteredInquiries.map((inquiry) => {
                const hasNotification = unreadNotifications.some(n => 
                  Boolean(n.link?.includes(inquiry.id)) && !n.isRead
                );
                
                return (
                  <motion.div key={inquiry.id} variants={{ hidden: { opacity: 0, scale: 0.95 }, show: { opacity: 1, scale: 1 } }}>
                    <InquiryCard
                      inquiry={inquiry}
                      hasNotification={hasNotification}
                      onViewDetails={() => {
                        setSelectedInquiry(inquiry);
                        setShowDetailsModal(true);
                      }}
                      onCancel={
                        inquiry.status === "PENDING"
                          ? () => handleCancelClick(inquiry)
                          : undefined
                      }
                    />
                  </motion.div>
                );
              })}
            </motion.div>
          )}

          {/* Inquiry Details Modal */}
          <InquiryDetailsModal
            inquiry={selectedInquiry || inquiries[0] || ({} as any)}
            isOpen={showDetailsModal}
            currentUserId={currentUserId}
            notification={selectedInquiry ? unreadNotifications.find(n => n.link?.includes(selectedInquiry.id)) : undefined}
            onClose={() => {
              setShowDetailsModal(false);
              setTimeout(() => setSelectedInquiry(null), 300);
            }}
            onMarkAsRead={() => {
              if (selectedInquiry) {
                const notif = unreadNotifications.find(n => n.link?.includes(selectedInquiry.id));
                if (notif) markAsRead(notif.id, "inquiry");
              }
            }}
            onCancel={
              selectedInquiry?.status === "PENDING"
                ? () => handleCancelClick(selectedInquiry)
                : undefined
            }
          />

          {/* Global Cancellation Confirmation */}
          <Modal 
            isOpen={showCancelConfirm} 
            onClose={() => setShowCancelConfirm(false)} 
            width="sm"
            fullOnMobile={false}
          >
            <ConfirmModal
              isOpen={showCancelConfirm}
              onClose={() => setShowCancelConfirm(false)}
              onConfirm={handleConfirmCancel}
              title="Cancel Inquiry?"
              message={inquiryToCancel ? `Are you sure you want to cancel your inquiry for ${inquiryToCancel.room.name}? This action cannot be undone.` : ""}
              confirmLabel="Yes, Cancel"
              cancelLabel="No, Keep It"
              isLoading={isCancelling}
              variant="danger"
            >
              <CancellationStrikeWarningCard 
                strikeStatus={strikeStatus} 
                isLoading={isLoadingStrikeStatus} 
              />
            </ConfirmModal>
          </Modal>

          {/* Inquiry Cancellation Reason Modal */}
          <Modal 
            isOpen={showCancelReason} 
            onClose={() => setShowCancelReason(false)} 
            width="md"
            title=""
            closeOnOutsideClick={false}
            hasFixedFooter={false}
            fullOnMobile={false}
          >
            <div className="flex flex-col h-auto max-h-[90vh] overflow-hidden bg-white dark:bg-gray-900 rounded-3xl relative">
              {/* X Close Button */}
              <button
                onClick={() => setShowCancelReason(false)}
                className="absolute top-4 right-4 z-10 p-2 hover:bg-gray-100 dark:hover:bg-white/5 rounded-full transition-colors text-gray-400 hover:text-gray-700 dark:hover:text-white"
                aria-label="Close"
              >
                <X size={18} />
              </button>
              {/* Header Banner - theme-aware */}
              <div className="bg-amber-500/10 dark:bg-amber-500/5 p-5 pr-12 border-b border-amber-500/20 dark:border-amber-500/10 flex items-center gap-4 shrink-0">
                <div className="p-3 bg-amber-500 text-white rounded-2xl shadow-lg shadow-amber-500/20 flex-shrink-0">
                  <Info size={20} strokeWidth={2.5} />
                </div>
                <div>
                  <h3 className="text-lg font-black text-gray-900 dark:text-white tracking-tight">Withdrawal Reason</h3>
                  <p className="text-[10px] font-bold text-amber-600 dark:text-amber-400 uppercase tracking-widest mt-0.5">
                    Help the host manage their room better
                  </p>
                </div>
              </div>

              {/* Body Content */}
              <div className="p-6 overflow-y-auto flex-1 sm:flex-initial flex flex-col justify-between sm:block overscroll-contain">
                <div>
                  <p className="text-[11px] font-medium text-gray-400 dark:text-gray-500 mb-5 leading-relaxed">
                    Select why you are withdrawing this inquiry. This helps with record keeping and keeps the platform fair.
                  </p>
                  
                  <CancellationStrikeWarningCard 
                    strikeStatus={strikeStatus} 
                    isLoading={isLoadingStrikeStatus} 
                  />
                  
                  <div className="grid grid-cols-1 gap-2 mb-5">
                    {[
                      { label: "Found another room already", icon: <Home size={16} /> },
                      { label: "Changed my mind about the location", icon: <MapPin size={16} /> },
                      { label: "Inquired by mistake", icon: <AlertCircle size={16} /> },
                      { label: "Room details don't fit my needs", icon: <FileText size={16} /> },
                      { label: "Stay dates no longer fit my schedule", icon: <Calendar size={16} /> },
                      { label: "Other", icon: <MoreHorizontal size={16} /> }
                    ].map((item, index) => (
                      <motion.button
                        key={item.label}
                        initial={{ opacity: 0, x: -8 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: index * 0.04 }}
                        onClick={() => setCancelReason(item.label)}
                        className={`group flex items-center gap-3 px-4 py-3 rounded-2xl border transition-all duration-200 text-left ${
                          cancelReason === item.label 
                            ? "border-primary bg-primary/5 dark:bg-primary/10 text-primary shadow-sm ring-2 ring-primary/10" 
                            : "border-gray-100 dark:border-gray-800 hover:border-gray-200 dark:hover:border-gray-700 bg-gray-50/80 dark:bg-gray-900/50 text-gray-600 dark:text-gray-300"
                        }`}
                      >
                        <div className={`p-2 rounded-xl flex-shrink-0 transition-colors ${
                          cancelReason === item.label 
                            ? "bg-primary text-white" 
                            : "bg-white dark:bg-gray-800 text-gray-400 group-hover:text-primary dark:group-hover:text-primary"
                        }`}>
                          {item.icon}
                        </div>
                        <span className="text-sm font-bold tracking-tight">{item.label}</span>
                      </motion.button>
                    ))}
                  </div>

                  <AnimatePresence>
                    {cancelReason === "Other" && (
                      <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        className="overflow-hidden mb-5"
                      >
                        <textarea
                          autoFocus
                          placeholder="Please specify your reason here..."
                          className="w-full p-4 border border-gray-100 dark:border-gray-800 dark:bg-gray-900 rounded-2xl focus:border-primary focus:ring-2 focus:ring-primary/10 outline-none text-sm font-medium transition-all min-h-[100px] dark:text-white resize-none"
                          onChange={(e) => setCancelReason(e.target.value)}
                        />
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-3 sm:pt-0">
                  <Button
                    outline
                    onClick={() => setShowCancelReason(false)}
                    className="rounded-2xl py-3 h-auto text-[10px] font-black uppercase tracking-widest"
                  >
                    Back
                  </Button>
                  <Button
                    onClick={handleFinalCancel}
                    isLoading={isCancelling}
                    disabled={!cancelReason}
                    className="rounded-2xl py-3 h-auto text-[10px] font-black uppercase tracking-widest shadow-lg shadow-primary/20"
                  >
                    Confirm Withdrawal
                  </Button>
                </div>
              </div>
            </div>
          </Modal>
        </>
      )}
    </div>
  );
}
