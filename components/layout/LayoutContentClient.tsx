'use client';

import React, { useEffect, Suspense } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import Navbar from '@/components/navbar';
import Footer from '@/components/layout/Footer';
import AuthErrorHandler from '@/components/auth/AuthErrorHandler';
import MobileBottomBar from '@/components/layout/MobileBottomBar';
import RightSwipePanel from '@/components/navbar/RightSwipePanel';
import UserBackToTop from '@/components/common/UserBackToTop';
import ChatBot from '@/components/ui/ChatBot';
import { User } from 'next-auth';
import { useLoadingStore } from '@/hooks/use-loading-store';
import UltimateLogoutOverlay from '@/components/navbar/UltimateLogoutOverlay';
import CompareFloatingBar from '@/components/compare/CompareFloatingBar';

interface LayoutContentClientProps {
  children: React.ReactNode;
  user?: (User & { id: string; role?: string });
}

const LayoutContentClient: React.FC<LayoutContentClientProps> = ({ children, user: userProp }) => {
  const pathname = (typeof usePathname === 'function' ? usePathname() : "") || "";
  const router = typeof useRouter === 'function' ? useRouter() : null;
  const sessionHook = useSession();
  const sessionUser = sessionHook?.data?.user as (User & { id: string; role?: string }) | undefined;
  const sessionStatus = sessionHook?.status;
  const user = userProp ?? sessionUser;
  const { isLoggingOut } = useLoadingStore();
  const isAdmin = pathname.startsWith('/admin');
  const isLandlord = pathname.startsWith('/landlord');
  const isHomePage = pathname === '/';
  const isListingDetail = pathname.startsWith('/listings/') && pathname.split('/').length > 2;
  const isDashboardPage = ['/inquiries', '/favorites', '/reservations', '/notifications', '/my-reviews', '/profile'].some(path => pathname.startsWith(path));
  
  const isMessages = pathname.startsWith('/messages');
  const isBecomeAHost = pathname.startsWith('/become-a-host');
  const isAuthErrorPage = ['/auth/locked', '/auth/suspended', '/auth/banned', '/blocked'].includes(pathname);
  const isInternalRole = user?.role === 'LANDLORD' || user?.role === 'ADMIN' || user?.role === 'SUPER_ADMIN' || user?.role === 'landlord' || user?.role === 'admin';

  // Client-side home redirect for internal roles so '/' remains off middleware and 100% Edge ISR-cached
  useEffect(() => {
    if (!isHomePage || sessionStatus !== 'authenticated' || !user?.role || !router) return;
    const roleUpper = user.role.toUpperCase();
    if (roleUpper === 'ADMIN' || roleUpper === 'SUPER_ADMIN') {
      router.replace('/admin');
    } else if (roleUpper === 'LANDLORD') {
      router.replace('/landlord');
    }
  }, [isHomePage, sessionStatus, user?.role, router]);
  
  useEffect(() => {
    // Force scroll to top on every navigation
    window.scrollTo(0, 0);
  }, [pathname]);

  const isAuthPage = pathname.startsWith('/forgot-password') || pathname.startsWith('/reset-password');
  const isFooterPage = ['/faqs', '/hosting', '/support', '/about', '/legal'].some(path => pathname.startsWith(path));
  const isStatusOrErrorPage = ['/unauthorized', '/not-found', '/error'].some(path => pathname.startsWith(path));
  
  const mobilePaddingTop = (isListingDetail || isMessages || isAuthPage || isHomePage || isBecomeAHost) ? 'pt-0' : (isDashboardPage ? 'pt-6' : 'pt-8');
  
  useEffect(() => {
    // Lock body scroll on the messages page for mobile to simulate a native app feel
    if (isMessages) {
      const checkScrollLock = () => {
        if (window.innerWidth < 768) {
          document.body.style.overflow = 'hidden';
        } else {
          document.body.style.overflow = '';
        }
      };
      
      checkScrollLock();
      window.addEventListener('resize', checkScrollLock);
      
      return () => {
        window.removeEventListener('resize', checkScrollLock);
        document.body.style.overflow = '';
      };
    } else {
      document.body.style.overflow = '';
    }
  }, [isMessages]);

  const isVerifyPage = pathname.startsWith('/verify');

  // BLOCK public UI for Admins, Landlords, verify pages, auth errors, and internal role unauthorized page
  if (isAdmin || isLandlord || isVerifyPage || isAuthErrorPage || (pathname === '/unauthorized' && isInternalRole)) {
    return <>{children}</>;
  }

  return (
    <>
      <Suspense fallback={null}>
        <AuthErrorHandler />
      </Suspense>
      <div className={isFooterPage ? "hidden md:block" : ""}>
        <Navbar user={user} />
      </div>
      <main className={`${(isAuthPage || isHomePage) ? 'md:pt-0' : 'md:pt-28'} ${mobilePaddingTop} ${isAuthPage ? '' : 'bg-[#F8FAF9] dark:bg-[#0f172a]'} transition-colors duration-300 ${(!isListingDetail && !isAuthPage && !isMessages && !isStatusOrErrorPage && !isBecomeAHost) ? 'pb-24' : ''} ${isAuthPage ? '' : 'overflow-x-hidden'}`}>
        {children}
      </main>
      <div className={(isMessages || isAuthPage || isBecomeAHost) ? "hidden md:block" : ""}>
        <Footer />
      </div>
      {!isListingDetail && !isStatusOrErrorPage && !isBecomeAHost && <MobileBottomBar user={user} />}
      <RightSwipePanel user={user} />
      <UserBackToTop />
      <ChatBot />
      <CompareFloatingBar />
      
      {/* Global Logout Overlay */}
      {isLoggingOut && <UltimateLogoutOverlay userName={user?.name} />}
    </>
  );
};

export default LayoutContentClient;
