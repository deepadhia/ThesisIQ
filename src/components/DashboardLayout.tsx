import { Suspense } from "react";
import { Outlet } from "react-router-dom";
import { LogOut } from "lucide-react";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/AppSidebar";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { useSystem } from "@/api/dashboard";
import { Link } from "react-router-dom";

/** Header health dot: real self-audit state, not decoration. */
function HealthDot() {
  const { data, error } = useSystem();
  const critical = data?.findings.some((f) => f.level === "critical");
  const warn = data?.findings.length;
  const [color, label] = error ? ["bg-muted-foreground", "status unknown"] : !data ? ["bg-muted-foreground animate-pulse", "checking"]
    : critical ? ["bg-red-500", "needs attention"] : warn ? ["bg-amber-500", `${warn} warning${warn > 1 ? "s" : ""}`] : ["bg-emerald-500", "healthy"];
  return (
    <Link to="/system" className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground" title="Pipeline health">
      <span className={`h-2 w-2 rounded-full ${color}`} />{label}
    </Link>
  );
}

export function DashboardLayout() {
  const { logout, user } = useAuth();
  return (
    <SidebarProvider>
      <div className="flex min-h-screen w-full">
        <AppSidebar />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-10 flex h-12 items-center border-b border-border bg-card/50 backdrop-blur-sm">
            <SidebarTrigger className="ml-2" />
            <div className="ml-auto mr-4 flex items-center gap-4">
              <HealthDot />
              {user?.username && <span className="hidden font-mono text-xs text-muted-foreground sm:inline">{user.username}</span>}
              <Button type="button" variant="ghost" size="sm" className="gap-1 text-xs" onClick={() => void logout()}>
                <LogOut className="h-3.5 w-3.5" />Log out
              </Button>
            </div>
          </header>
          <main className="min-w-0 flex-1 overflow-auto p-4 sm:p-6">
            {/* pages are lazy chunks: the sidebar and header stay while one loads */}
            <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}><Outlet /></Suspense>
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
