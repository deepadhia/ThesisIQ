import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { AuthProvider } from "@/contexts/AuthContext";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { DashboardLayout } from "@/components/DashboardLayout";
import { ApiError } from "@/api/dashboard";
import { lazy } from "react";
import LoginPage from "./pages/LoginPage";

// Each page is its own chunk: the first visit downloads the layout and the page it opens, not all six.
const PortfolioPage = lazy(() => import("./pages/PortfolioPage"));
const SharePage = lazy(() => import("./pages/SharePage"));
const AlertsPage = lazy(() => import("./pages/AlertsPage"));
const SystemPage = lazy(() => import("./pages/SystemPage"));
const UniversePage = lazy(() => import("./pages/UniversePage"));
const CalendarPage = lazy(() => import("./pages/CalendarPage"));
const GuidanceReviewPage = lazy(() => import("./pages/GuidanceReviewPage"));
const NotFound = lazy(() => import("./pages/NotFound"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: false,
      // never retry a 4xx (bad request, session expired, not tracked); retry a transient server error once
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 1,
    },
  },
});

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Sonner />
      <BrowserRouter>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<ProtectedRoute />}>
              <Route element={<DashboardLayout />}>
                <Route path="/" element={<PortfolioPage />} />
                <Route path="/stocks" element={<UniversePage />} />
                <Route path="/stocks/:ticker" element={<SharePage />} />
                <Route path="/alerts" element={<AlertsPage />} />
                <Route path="/review" element={<GuidanceReviewPage />} />
                <Route path="/calendar" element={<CalendarPage />} />
                <Route path="/system" element={<SystemPage />} />
                <Route path="*" element={<NotFound />} />
              </Route>
            </Route>
          </Routes>
        </AuthProvider>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
