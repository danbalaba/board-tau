"use client";

import React, { useState, useEffect, useRef } from "react";
import { motion } from "framer-motion";
import { headlineFadeIn, subtitleFadeIn, searchBarEntrance } from "@/utils/motion";
import SearchManager from "@/components/navbar/SearchManager";

export default function HeroSection() {
  const [isScrolled, setIsScrolled] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let rafId: number | null = null;
    let lastScrolled = false;

    const evaluateScroll = () => {
      rafId = null;
      const body = document.body;
      const isLocked =
        body.classList.contains("fixed") ||
        body.style.position === "fixed" ||
        document.documentElement.style.overflow === "hidden";
      let scrollTop = window.scrollY;

      if (isLocked && body.style.top) {
        scrollTop = Math.abs(parseFloat(body.style.top)) || 0;
      }

      const nextScrolled = scrollTop > 80;
      if (nextScrolled !== lastScrolled) {
        lastScrolled = nextScrolled;
        setIsScrolled(nextScrolled);
      }
    };

    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(evaluateScroll);
    };

    // Initial check
    evaluateScroll();

    window.addEventListener("scroll", handleScroll, { passive: true });

    // Listen to DOM mutations to catch when a modal locks the body
    const observer = new MutationObserver(() => {
      handleScroll();
    });

    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", handleScroll);
      observer.disconnect();
    };
  }, []);

  return (
    <section ref={containerRef} className="relative min-h-[460px] md:min-h-[550px] overflow-hidden pt-20 md:pt-28 pb-10 md:pb-0">
      {/* Dark Mode Static Background */}
      <div className="absolute inset-0 hidden dark:block bg-gradient-to-br from-[#0f172a] via-[#1e293b] to-[#0f172a]" />

      {/* Light Mode - Bold Base Gradient Atmosphere */}
      <div className="absolute inset-0 dark:hidden bg-gradient-to-br from-[#e6f4f1] via-[#f0f9ff] to-[#f8fafc]" />

      {/* Light Mode - Multi-stop Radial Atmosphere (zero-blur GPU-friendly replacement for stacked blur-[120px] layers) */}
      <div
        className="absolute inset-0 dark:hidden pointer-events-none"
        style={{
          background: [
            "radial-gradient(ellipse 60% 50% at 50% 25%, rgba(187, 247, 208, 0.42) 0%, transparent 70%)",
            "radial-gradient(ellipse 55% 40% at 50% 78%, rgba(186, 230, 253, 0.36) 0%, transparent 70%)",
            "radial-gradient(ellipse 45% 45% at 20% 35%, rgba(134, 239, 172, 0.22) 0%, transparent 60%)",
            "radial-gradient(ellipse 50% 45% at 90% 90%, rgba(125, 211, 252, 0.18) 0%, transparent 60%)",
            "radial-gradient(circle at 50% 28%, rgba(255, 255, 255, 0.55) 0%, transparent 62%)",
          ].join(", "),
        }}
      />

      {/* Dark Mode - Soft Radial Highlight (zero-blur GPU-friendly) */}
      <div
        className="absolute inset-0 hidden dark:block pointer-events-none"
        style={{
          background: [
            "radial-gradient(ellipse 65% 55% at 50% 25%, rgba(30, 41, 59, 0.45) 0%, transparent 70%)",
            "radial-gradient(ellipse 55% 45% at 50% 78%, rgba(47, 125, 109, 0.16) 0%, transparent 70%)",
          ].join(", "),
        }}
      />

      {/* Enhanced Vignette */}
      <div className="absolute inset-0 bg-gradient-to-br from-transparent via-transparent to-black/20 dark:to-black/30 pointer-events-none" />

      <motion.div
        className="relative main-container h-full min-h-[460px] md:min-h-[550px] flex flex-col items-center justify-between"
        initial="hidden"
        animate="show"
      >
        {/* Main content with parallax */}
        <motion.div
          className="flex-1 flex flex-col items-center justify-center md:justify-start w-full max-w-5xl text-center py-4 md:pt-20 md:pb-12"
        >
          <motion.h1
            variants={headlineFadeIn}
            initial="hidden"
            animate="show"
            className="text-4xl sm:text-6xl md:text-8xl font-bold tracking-tighter mb-4 md:mb-8 bg-clip-text text-transparent bg-gradient-to-r from-gray-900 to-gray-700 dark:from-white dark:to-gray-300 drop-shadow-lg"
            style={{
              textShadow: '0 4px 20px rgba(0, 0, 0, 0.05), 0 0 60px rgba(47, 125, 109, 0.08)'
            }}
          >
            Find your perfect boarding house
          </motion.h1>
          <motion.p
            variants={subtitleFadeIn}
            initial="hidden"
            animate="show"
            className="text-lg sm:text-xl md:text-2xl max-w-3xl mx-auto px-4 text-gray-600 dark:text-gray-300 leading-relaxed font-normal"
            style={{
              textShadow: '0 2px 10px rgba(0, 0, 0, 0.03)'
            }}
          >
            Discover comfortable and affordable accommodations near your university
          </motion.p>
        </motion.div>

        {/* Search bar with floating animation */}
        <motion.div
          variants={searchBarEntrance}
          initial="hidden"
          animate={{
            scale: isScrolled ? 0.95 : 1,
            opacity: isScrolled ? 0.95 : 1,
            y: isScrolled ? -10 : 0,
          }}
          transition={{
            duration: 0.45,
            ease: [0.22, 1, 0.36, 1],
            delayChildren: 0.05,
            staggerChildren: 0.03
          }}
          className="w-full relative md:absolute md:bottom-0 md:left-0 pt-4 pb-4 md:pb-12"
        >
          <div className="w-full max-w-5xl mx-auto px-4">
            <SearchManager isScrolled={isScrolled} />
          </div>
        </motion.div>
      </motion.div>
    </section>
  );
}
