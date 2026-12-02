import React from "react";
import LayoutContentClient from "./LayoutContentClient";

interface LayoutContentProps {
  children: React.ReactNode;
}

/**
 * Pure pass-through shell so RootLayout never reads request cookies/session
 * on the server, preserving Edge ISR and static prerendering across all public pages.
 */
const LayoutContent: React.FC<LayoutContentProps> = ({ children }) => {
  return <LayoutContentClient>{children}</LayoutContentClient>;
};

export default LayoutContent;
