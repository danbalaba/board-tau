"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import Heading from "@/components/common/Heading";
import Button from "@/components/common/Button";
import ReservationCard from "@/components/reservations/ReservationCard";
import ReservationDetailsModal from "@/components/reservations/ReservationDetailsModal";
import PaymentModal from "@/components/reservations/PaymentModal";
import ReviewModal from "@/components/modals/ReviewModal";
import { Search, Filter, Loader2, ArrowUpDown, Clock, DollarSign, CheckCircle, RefreshCcw, Check } from "lucide-react";
import { cn } from "@/utils/helper";
import { motion, AnimatePresence } from "framer-motion";
import ModernSelect from "@/components/common/ModernSelect";
import ConfirmModal from "@/components/common/ConfirmModal";
import {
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
    X
} from "lucide-react";
import Modal from "@/components/modals/Modal";
import ModernLoader from "@/components/common/ModernLoader";
import { useSearchParams } from "next/navigation";
import toast from "react-hot-toast";
import { UserMobileFilterSheet } from "@/components/common/UserMobileFilterSheet";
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

interface ReservationListing {
    id: string;
    userId?: string;
    title: string;
    imageSrc: string;
    location: any;
    region?: string;
    country?: string;
}

interface ReservationRoom {
    id: string;
    name: string;
    price: number;
    reservationFee: number;
    roomType: string;
    images: Array<{
        id: string;
        url: string;
    }>;
}

interface Reservation {
    id: string;
    listingId: string;
    roomId: string;
    userId: string;
    startDate: string;
    endDate: string;
    durationInDays: number;
    totalPrice: number;
    occupantsCount: number;
    status: string;
    paymentStatus: string;
    paymentMethod?: string;
    preferredPaymentMethod?: string;
    paymentReference?: string;
    createdAt: string;
    hasReview?: boolean;
    listing: ReservationListing;
    room: ReservationRoom;
}

interface ReservationsClientProps {
    initialReservations: Reservation[];
    userId: string;
}

import { useNotification } from "@/context/NotificationContext";

const ReservationsClient: React.FC<ReservationsClientProps> = ({
    initialReservations,
    userId,
}) => {
    const router = useRouter();
    const { data: session } = useSession();

    const [reservations, setReservations] = useState<Reservation[]>(initialReservations);
    const [filteredReservations, setFilteredReservations] = useState<Reservation[]>(initialReservations);
    const { notifications, markAsRead } = useNotification();
    const unreadNotifications = notifications.filter(n => !n.isRead && n.type === "reservation");

    // Sync state with server props when router.refresh() is called
    useEffect(() => {
        setReservations(initialReservations);
    }, [initialReservations]);

    // Real-time Pusher listener for reservation updates
    useEffect(() => {
        if (!userId) return;

        const channelName = `private-user-${userId}`;
        const channel = pusherClient.subscribe(channelName);

        const handleReservationUpdated = (data: any) => {
            if (!data || !data.entityId) return;

            setReservations((prev) => {
                const index = prev.findIndex((r) => r.id === data.entityId);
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
                    paymentStatus: data.payload?.paymentStatus || updated[index].paymentStatus,
                    ...(data.payload || {}),
                };
                return updated;
            });

            setSelectedReservation((prevSelected) => {
                if (prevSelected && prevSelected.id === data.entityId) {
                    return {
                        ...prevSelected,
                        status: data.status || prevSelected.status,
                        paymentStatus: data.payload?.paymentStatus || prevSelected.paymentStatus,
                        ...(data.payload || {}),
                    };
                }
                return prevSelected;
            });
        };

        channel.bind("reservation-updated", handleReservationUpdated);

        return () => {
            channel.unbind("reservation-updated", handleReservationUpdated);
        };
    }, [userId]);

    const [searchQuery, setSearchQuery] = useState("");
    const [statusFilter, setStatusFilter] = useState("ALL");
    const [sortBy, setSortBy] = useState("newest");

    const [selectedReservation, setSelectedReservation] = useState<Reservation | null>(null);
    const [showDetailsModal, setShowDetailsModal] = useState(false);
    const [showPaymentModal, setShowPaymentModal] = useState(false);
    const [showReviewModal, setShowReviewModal] = useState(false);
    const [isCancelling, setIsCancelling] = useState(false);
    const [showCancelConfirm, setShowCancelConfirm] = useState(false);
    const [reservationToCancel, setReservationToCancel] = useState<Reservation | null>(null);
    const [showCancelReason, setShowCancelReason] = useState(false);
    const [cancelReason, setCancelReason] = useState("");
    const [strikeStatus, setStrikeStatus] = useState<any>(null);
    const [isLoadingStrikeStatus, setIsLoadingStrikeStatus] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [isMounted, setIsMounted] = useState(false);

    useEffect(() => {
        // Air-gap buffer (800ms) to ensure root dots loader is completely gone
        const timer = setTimeout(() => {
            setIsMounted(true);
            // Now start the internal loading phase
            setIsLoading(true);

            const contentTimer = setTimeout(() => {
                setIsLoading(false);
            }, 1000); // Content load duration

            return () => clearTimeout(contentTimer);
        }, 800);

        return () => clearTimeout(timer);
    }, []);

    const searchParams = useSearchParams();
    const statusParam = searchParams.get("status");
    const methodParam = searchParams.get("method");
    const sessionIdParam = searchParams.get("session_id");
    const hasSyncedPaymentRef = React.useRef(false);
    const cancellingRef = React.useRef(false);

    // Step 2b: Handle Auto-Sync on successful payment redirect
    useEffect(() => {
        if (statusParam === "success" && isMounted && !hasSyncedPaymentRef.current) {
            hasSyncedPaymentRef.current = true;
            const syncPayment = async () => {
                const toastId = toast.loading("Verifying your payment... Just a moment!");

                try {
                    // 1. Give it 1 second for the webhook to potentially beat us to it
                    await new Promise(resolve => setTimeout(resolve, 1500));

                    // 2. Call the manual sync API via POST (never mutating GET) to verify with provider
                    const response = await fetch("/api/reservations/sync-payment", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(sessionIdParam ? { sessionId: sessionIdParam } : {}),
                    });
                    if (!response) {
                        throw new Error("No response received from sync-payment API");
                    }
                    const data = typeof response.json === "function" ? await response.json() : null;
                    if (!data) {
                        throw new Error("Invalid or empty response from sync-payment API");
                    }

                    if (data.success) {
                        toast.success("Payment Received! Your room is now RESERVED.", { id: toastId, duration: 5000 });
                        // 3. Force a refresh to show the "RESERVED" badge instantly
                        router.refresh();
                    } else {
                        // Already sync-ed or no pending found, just refresh
                        router.refresh();
                        toast.dismiss(toastId);
                    }
                } catch (error) {
                    if (process.env.NODE_ENV !== 'test') {
                        console.error("Sync error:", error);
                    }
                    toast.error("Still processing... Try refreshing manually in a bit.", { id: toastId });
                }
            };

            syncPayment();
            window.history.replaceState({}, '', '/reservations');
        }

        if (statusParam === "cancelled" && isMounted) {
            toast.error("Payment was cancelled or failed. Please try again.");
            window.history.replaceState({}, '', '/reservations');
        }
    }, [statusParam, sessionIdParam, isMounted, router]);

    const hasAutoOpened = React.useRef(false);
    
    // Auto-open modal if ID param exists (for notifications)
    useEffect(() => {
        const id = searchParams.get("id");
        if (id && reservations.length > 0 && isMounted && !hasAutoOpened.current) {
            const reservation = reservations.find(r => r.id === id);
            if (reservation) {
                setSelectedReservation(reservation);
                setShowDetailsModal(true);
                hasAutoOpened.current = true;
            }
        }
    }, [searchParams, reservations, isMounted]);

    // Handle Loading state during filtering/sorting/searching
    useEffect(() => {
        if (!isMounted) return;

        setIsLoading(true);
        const timer = setTimeout(() => {
            setIsLoading(false);
        }, 600); // Quick sync feel

        return () => clearTimeout(timer);
    }, [searchQuery, statusFilter, sortBy, isMounted]);

    // Filter and sort reservations
    useEffect(() => {
        let filtered = [...reservations];

        // Apply status filter
        if (statusFilter !== "ALL") {
            filtered = filtered.filter(r => r.status === statusFilter);
        }

        // Apply search filter
        if (searchQuery) {
            const query = searchQuery.toLowerCase();
            filtered = filtered.filter(r =>
                r.room.name.toLowerCase().includes(query) ||
                r.listing.title.toLowerCase().includes(query) ||
                (r.listing.region && r.listing.region.toLowerCase().includes(query)) ||
                (r.listing.country && r.listing.country.toLowerCase().includes(query))
            );
        }

        // Apply sorting
        filtered.sort((a, b) => {
            if (sortBy === "newest") {
                return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
            } else if (sortBy === "oldest") {
                return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
            } else if (sortBy === "price-high") {
                return b.totalPrice - a.totalPrice;
            } else if (sortBy === "price-low") {
                return a.totalPrice - b.totalPrice;
            }
            return 0;
        });

        setFilteredReservations(filtered);
    }, [reservations, statusFilter, searchQuery, sortBy]);

    const handleViewDetails = (reservation: Reservation) => {
        setSelectedReservation(reservation);
        setShowDetailsModal(true);
    };

    const handlePayNow = (reservation: Reservation) => {
        setSelectedReservation(reservation);
        setShowDetailsModal(false);
        setShowPaymentModal(true);
    };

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

    const handleCancelClick = async (reservation: Reservation) => {
        setReservationToCancel(reservation);
        await fetchStrikeStatus();
        setShowCancelConfirm(true);
    };

    const handleConfirmCancel = () => {
        setShowCancelConfirm(false);
        setShowCancelReason(true);
    };

    const handleFinalCancel = async () => {
        if (!reservationToCancel || cancellingRef.current) return;

        cancellingRef.current = true;
        setIsCancelling(true);
        try {
            const response = await fetch(`/api/reservations/${reservationToCancel.id}/cancel`, {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ reason: cancelReason || "No reason provided" }),
            });

            if (!response.ok) {
                const data = await response.json();
                throw new Error(data.message || "Failed to cancel reservation");
            }

            // Update local state
            setReservations(prev =>
                prev.map(r =>
                    r.id === reservationToCancel.id
                        ? { ...r, status: "CANCELLED" as any }
                        : r
                )
            );
            setShowDetailsModal(false);
            setShowCancelConfirm(false);
            setShowCancelReason(false);
            setReservationToCancel(null);
            setCancelReason("");
        } catch (error: any) {
            alert(error.message || "An error occurred");
        } finally {
            cancellingRef.current = false;
            setIsCancelling(false);
        }
    };

    const handlePaymentSuccess = () => {
        // Refresh the page to get updated data
        router.refresh();
    };

    const handleReview = (reservation: Reservation) => {
        setSelectedReservation(reservation);
        setShowReviewModal(true);
    };

    const statusOptions = [
        { value: "ALL", label: "All", color: "bg-gray-400" },
        { value: "PENDING_PAYMENT", label: "Pending Payment", color: "bg-amber-500" },
        { value: "RESERVED", label: "Reserved", color: "bg-emerald-500" },
        { value: "CHECKED_IN", label: "Checked In", color: "bg-blue-500" },
        { value: "COMPLETED", label: "Completed", color: "bg-purple-500" },
        { value: "CANCELLED", label: "Cancelled", color: "bg-rose-500" },
        { value: "EXPIRED", label: "Expired", color: "bg-gray-500" },
    ];

    const sortOptions = [
        { value: "newest", label: "Newest", icon: <Clock size={16} /> },
        { value: "oldest", label: "Oldest", icon: <Clock size={16} className="opacity-50" /> },
        { value: "price-high", label: "Price: High", icon: <DollarSign size={16} /> },
        { value: "price-low", label: "Price: Low", icon: <DollarSign size={16} className="opacity-50" /> },
    ];

    if (!isMounted) return null;

    return (
        <section className="main-container">
            <Heading
                title="My Reservations"
                subtitle="Manage your approved boarding house reservations"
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
                            placeholder="Search by room name or location..."
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            className="w-full pl-12 pr-4 py-3 border border-transparent rounded-xl bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-primary/50 shadow-sm transition-all text-sm"
                        />
                    </div>

                    {/* Mobile Filter Sheet Drawer */}
                    <UserMobileFilterSheet
                        activeFilterCount={(statusFilter !== "ALL" ? 1 : 0) + (sortBy !== "newest" ? 1 : 0)}
                        onClearAll={() => {
                            setStatusFilter("ALL");
                            setSortBy("newest");
                        }}
                    >
                        <div className="space-y-6">
                            {/* Status Section */}
                            <div className="space-y-2.5">
                                <span className="text-xs font-black uppercase tracking-wider text-gray-500 dark:text-gray-400 flex items-center gap-1.5">
                                    <Filter size={14} className="text-primary" /> Reservation Status
                                </span>
                                <div className="grid grid-cols-2 gap-2">
                                    {statusOptions.map((opt) => (
                                        <button
                                            key={opt.value}
                                            type="button"
                                            onClick={() => setStatusFilter(opt.value)}
                                            className={cn(
                                                "px-3 py-2.5 rounded-xl text-xs font-extrabold uppercase tracking-wider border transition-all flex items-center justify-between cursor-pointer",
                                                statusFilter === opt.value
                                                    ? "bg-primary/10 text-primary border-primary/30 font-black shadow-xs"
                                                    : "bg-gray-50 dark:bg-gray-800/80 text-gray-700 dark:text-gray-300 border-gray-200/60 dark:border-gray-700/60 hover:bg-gray-100"
                                            )}
                                        >
                                            <span className="truncate">{opt.label}</span>
                                            {statusFilter === opt.value && <Check size={14} strokeWidth={3} className="text-primary shrink-0 ml-1" />}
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
                                            <span className="truncate">{opt.label}</span>
                                            {sortBy === opt.value && <Check size={14} strokeWidth={3} className="text-primary shrink-0 ml-1" />}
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
                        onChange={setStatusFilter}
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
                    <ModernLoader text="Loading reservations..." mascotSrc="/assets/mascot/kerby-global-scooter.png" />
                </div>
            ) : (
                <>
                    {/* Reservations Grid */}
                    {filteredReservations.length === 0 ? (
                        <div className="text-center py-20 px-6 bg-gray-50/50 dark:bg-gray-900/20 rounded-[3rem] border-2 border-dashed border-gray-200 dark:border-gray-800">
                            <div className="w-16 h-16 bg-white dark:bg-gray-800 rounded-2xl flex items-center justify-center mx-auto mb-6 shadow-sm border border-gray-100 dark:border-gray-700">
                                <Search className="h-8 w-8 text-gray-300" />
                            </div>
                            <h3 className="text-xl font-black text-gray-900 dark:text-white mb-2">
                                No Reservations Found
                            </h3>
                            <p className="text-sm font-medium text-gray-500 dark:text-gray-400 mb-8 max-w-xs mx-auto">
                                You haven't made any reservations yet. Start by sending an inquiry to find your perfect room.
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
                            className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-6 mt-8"
                        >
                            {filteredReservations.map((reservation) => {
                                // Match unread notifications that specifically contain this reservation's ID in their link
                                const hasNotification = unreadNotifications.some(n => 
                                    n.link.includes(reservation.id) && !n.isRead
                                );

                                return (
                                    <motion.div key={reservation.id} variants={{ hidden: { opacity: 0, scale: 0.95 }, show: { opacity: 1, scale: 1 } }}>
                                        <ReservationCard
                                            reservation={reservation}
                                            hasNotification={hasNotification}
                                            currentUserName={session?.user?.name || "Tenant"}
                                            currentUserEmail={session?.user?.email || "tenant@example.com"}
                                            onViewDetails={() => handleViewDetails(reservation)}
                                            onPayNow={() => handlePayNow(reservation)}
                                            onCancel={() => handleCancelClick(reservation)}
                                            onReview={() => handleReview(reservation)}
                                        />
                                    </motion.div>
                                );
                            })}
                        </motion.div>
                    )}
                </>
            )}

            {/* Review Modal */}
            {selectedReservation && (
                <ReviewModal
                    reservation={selectedReservation}
                    isOpen={showReviewModal}
                    onClose={() => setShowReviewModal(false)}
                />
            )}

            {/* Reservation Details Modal */}
            {selectedReservation && (
                <ReservationDetailsModal
                    reservation={selectedReservation}
                    isOpen={showDetailsModal}
                    currentUserId={userId}
                    currentUserName={session?.user?.name || "Tenant"}
                    currentUserEmail={session?.user?.email || "tenant@example.com"}
                    notification={unreadNotifications.find(n => n.link.includes(selectedReservation.id))}
                    onClose={() => {
                        setShowDetailsModal(false);
                    }}
                    onMarkAsRead={() => {
                        const notif = unreadNotifications.find(n => n.link.includes(selectedReservation.id));
                        if (notif) markAsRead(notif.id, "reservation");
                    }}
                    onPayNow={() => {
                        setShowDetailsModal(false);
                        setShowPaymentModal(true);
                    }}
                    onCancel={() => handleCancelClick(selectedReservation)}
                />
            )}

            {/* Cancel Confirmation Modal */}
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
                    title="Cancel Reservation?"
                    message={reservationToCancel ? `Are you sure you want to cancel your reservation for ${reservationToCancel.room.name}? This action cannot be undone.` : ""}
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

            {/* Cancel Reason Modal */}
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
                    <div className="bg-primary/10 dark:bg-primary/5 p-5 pr-12 border-b border-primary/20 dark:border-primary/10 flex items-center gap-4 shrink-0">
                        <div className="p-3 bg-primary text-white rounded-2xl shadow-lg shadow-primary/20 flex-shrink-0">
                            <AlertCircle size={20} strokeWidth={2.5} />
                        </div>
                        <div>
                            <h3 className="text-lg font-black text-gray-900 dark:text-white tracking-tight">Cancellation Details</h3>
                            <p className="text-[10px] font-bold text-primary dark:text-primary/70 uppercase tracking-widest mt-0.5">
                                Help us improve the community
                            </p>
                        </div>
                    </div>

                    {/* Body Content */}
                    <div className="p-6 overflow-y-auto flex-1 sm:flex-initial flex flex-col justify-between sm:block overscroll-contain">
                        <div>
                            <p className="text-[11px] font-medium text-gray-400 dark:text-gray-500 mb-5 leading-relaxed">
                                Please let the landlord know why you're cancelling. This helps with record keeping and keeps the platform fair.
                            </p>

                            <CancellationStrikeWarningCard 
                                strikeStatus={strikeStatus} 
                                isLoading={isLoadingStrikeStatus} 
                            />

                            <div className="grid grid-cols-1 gap-2 mb-5">
                                {[
                                    { label: "Financial constraints", icon: <DollarSign size={16} /> },
                                    { label: "Family emergency / Health reasons", icon: <HeartPulse size={16} /> },
                                    { label: "Found a better boarding house", icon: <Building2 size={16} /> },
                                    { label: "Change of residence plan (Relocation)", icon: <Truck size={16} /> },
                                    { label: "School/Work schedule changed", icon: <GraduationCap size={16} /> },
                                    { label: "Other", icon: <MoreHorizontal size={16} /> }
                                ].map((item, index) => (
                                    <motion.button
                                        key={item.label}
                                        initial={{ opacity: 0, x: -8 }}
                                        animate={{ opacity: 1, x: 0 }}
                                        transition={{ delay: index * 0.04 }}
                                        onClick={() => setCancelReason(item.label)}
                                        className={`group flex items-center gap-3 px-4 py-3 rounded-2xl border transition-all duration-200 text-left ${cancelReason === item.label
                                            ? "border-primary bg-primary/5 dark:bg-primary/10 text-primary shadow-sm ring-2 ring-primary/10"
                                            : "border-gray-100 dark:border-gray-800 hover:border-gray-200 dark:hover:border-gray-700 bg-gray-50/80 dark:bg-gray-900/50 text-gray-600 dark:text-gray-300"
                                        }`}
                                    >
                                        <div className={`p-2 rounded-xl flex-shrink-0 transition-colors ${cancelReason === item.label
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
                                Go Back
                            </Button>
                            <Button
                                onClick={handleFinalCancel}
                                isLoading={isCancelling}
                                disabled={!cancelReason}
                                className="rounded-2xl py-3 h-auto text-[10px] font-black uppercase tracking-widest shadow-lg shadow-primary/20"
                            >
                                Submit Cancellation
                            </Button>
                        </div>
                    </div>
                </div>
            </Modal>


            {/* Payment Modal */}
            {selectedReservation && (
                <PaymentModal
                    reservation={selectedReservation}
                    isOpen={showPaymentModal}
                    onClose={() => setShowPaymentModal(false)}
                    onPaymentSuccess={handlePaymentSuccess}
                />
            )}
        </section>
    );
};

export default ReservationsClient;
