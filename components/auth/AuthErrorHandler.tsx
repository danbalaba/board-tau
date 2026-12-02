"use client";
import React, { useEffect, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { sanitizeCallbackUrl } from "@/lib/security/sanitize";

function AuthErrorHandlerInner() {
  const searchParams = useSearchParams();
  const router = useRouter();

  useEffect(() => {
    const error = searchParams.get("error");
    const callbackUrl = searchParams.get("callbackUrl");

    if (error && error.trim()) {
      let errorMessage = "An error occurred during authentication";

      if (error === "OAuthAccountNotLinked") {
        errorMessage =
          "An account with this email already exists. Please log in using your existing account type or use a different email.";
      } else if (error === "CredentialsSignin") {
        errorMessage = "Invalid email or password";
      } else if (error === "OAuthCreateAccount") {
        errorMessage = "Failed to create account. Please try again.";
      } else if (error === "OAuthCallback") {
        // This is a generic OAuth callback error - show a user-friendly message
        errorMessage = "Failed to complete sign in. Please try again.";
      } else if (error === "Callback") {
        // This is a generic error - don't show anything
        return;
      } else {
        errorMessage = `Authentication error: ${error}`;
      }

      toast.error(errorMessage);

      // Sanitize callbackUrl to prevent open redirect attacks
      const targetUrl = sanitizeCallbackUrl(callbackUrl, "/");
      router.replace(targetUrl);
    }
  }, [searchParams, router]);

  return null;
}

const AuthErrorHandler = () => {
  return (
    <Suspense fallback={null}>
      <AuthErrorHandlerInner />
    </Suspense>
  );
};

export default AuthErrorHandler;
