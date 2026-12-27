// Composition root for cross-cutting providers.
//
// All app-wide providers (router, query client, tooltip, toaster) live
// here so that `App` itself only owns route definitions and auth status.
// Adding a new provider should not require touching `App` or `main`.

import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { type ReactNode, useRef, useState } from "react";
import { BrowserRouter, useLocation } from "react-router-dom";
import { ClerkHostedProvider } from "@/app/ClerkHostedProvider";
import { PreviewIdentityOverlay } from "@/app/PreviewIdentityOverlay";
import { NotableSplash } from "@/components/NotableLogo";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { usePublicConfig } from "@/data/config";
import { NotesPreferencesProvider } from "@/features/editor/notes/preferences";
import { createQueryClient } from "@/lib/api/query-client";
import { isPublicVisitorPath, rememberDeploymentMode } from "@/lib/hosted-navigation";
import { ThemeProvider } from "@/lib/theme";
import { hasSsrLanding } from "./ssrLanding";

export function AppProviders({ children }: { children: ReactNode }) {
  // useState ensures we create exactly one QueryClient for the lifetime of
  // the app, including under React.StrictMode's double-invoke in dev.
  const [client] = useState(createQueryClient);

  return (
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <ThemeProvider>
          <NotesPreferencesProvider>
            <TooltipProvider>
              <HostedAuthGate>{children}</HostedAuthGate>
              <PreviewIdentityOverlay />
              <Toaster position="bottom-right" />
              {import.meta.env.DEV && import.meta.env.VITE_ENABLE_QUERY_DEVTOOLS === "true" && (
                <ReactQueryDevtools buttonPosition="bottom-left" />
              )}
            </TooltipProvider>
          </NotesPreferencesProvider>
        </ThemeProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export function HostedAuthGate({ children }: { children: ReactNode }) {
  const config = usePublicConfig();
  const location = useLocation();
  rememberDeploymentMode(config.data?.mode);
  const visitor = isPublicVisitorPath(location.pathname, config.data?.mode);
  // When the Worker delivered a server-rendered landing page, keep it visible
  // while config resolves. Otherwise preserve the ordinary boot splash.
  const ssrBoot = useRef(hasSsrLanding());
  if (config.isPending && !visitor) return ssrBoot.current ? null : <NotableSplash />;
  if (config.data?.mode === "hosted" && config.data.clerkPublishableKey) {
    return (
      <ClerkHostedProvider publishableKey={config.data.clerkPublishableKey}>
        {children}
      </ClerkHostedProvider>
    );
  }
  return children;
}
