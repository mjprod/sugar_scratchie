import React, { Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { setWasmUrl } from "@lottiefiles/dotlottie-react";
import { Theme } from "@radix-ui/themes";
import { DashboardLoginPage } from "./DashboardLoginPage";
import { GamePage } from "./GamePage";
import { ModelsPage } from "./ModelsPage";
import { PacksPage } from "./PacksPage";
import { OperatorGate } from "./OperatorGate";
import { fetchOperatorSession } from "./shared/api";
import { PhotoScratchTest } from "./PhotoScratchTest";
import { SessionsPage } from "./SessionsPage";
import { ThemesPage } from "./ThemesPage";
import { AiModelsPage } from "./AiModelsPage";
import { SymbolsPage } from "./SymbolsPage";
import { UsersPage } from "./UsersPage";
import { PictureFlowPage } from "./pictureFlow/PictureFlowPage";
import { VideoFlowDesignerPage } from "./videoFlow/VideoFlowDesignerPage";
import { VideoFlowHubPage } from "./videoFlow/VideoFlowHubPage";
import { LiteFlowPage } from "./videoFlow/lite/LiteFlowPage";
import { VideoFlowRunPage } from "./videoFlow/VideoFlowRunPage";
import { SugarDressPage } from "./sugarDress/SugarDressPage";
import { LeoUiPage } from "./leoUi/LeoUiPage";
import "@radix-ui/themes/styles.css";
import "./styles.css";

const VideoTransitionPlaygroundRoute = () => {
  const [Page, setPage] = useState<React.ComponentType | null>(null);

  useEffect(() => {
    let cancelled = false;
    void import("./VideoTransitionPlayground").then((m) => {
      if (cancelled) return;
      setPage(() => m.VideoTransitionPlayground);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return Page ? <Page /> : null;
};

// Self-hosted (see scripts/copy-dotlottie-wasm.mjs) so every Lottie —
// e.g. GameSymbolIcon and InitialCountdown — loads its WASM
// from this origin instead of the library's default cdn.jsdelivr.net, which
// can silently break rendering (nothing renders, no error) on
// networks that can't reach that CDN.
setWasmUrl(new URL("/wasm/dotlottie-player.wasm", window.location.origin).href);

function normalizePath(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

function withOperatorGate(Page: React.ComponentType): React.ComponentType {
  function GatedPage() {
    return (
      <OperatorGate>
        <Page />
      </OperatorGate>
    );
  }
  GatedPage.displayName = `OperatorGate(${Page.displayName || Page.name || "Page"})`;
  return GatedPage;
}

const GatedModelsPage = withOperatorGate(ModelsPage);
const GatedPacksPage = withOperatorGate(PacksPage);
const GatedThemesPage = withOperatorGate(ThemesPage);
const GatedSessionsPage = withOperatorGate(SessionsPage);
const GatedAiModelsPage = withOperatorGate(AiModelsPage);
const GatedUsersPage = withOperatorGate(UsersPage);
const GatedSymbolsPage = withOperatorGate(SymbolsPage);
const GatedPictureFlowPage = withOperatorGate(PictureFlowPage);
const GatedVideoFlowDesignerPage = withOperatorGate(VideoFlowDesignerPage);
const GatedVideoFlowRunPage = withOperatorGate(VideoFlowRunPage);
const GatedVideoFlowLitePage = withOperatorGate(LiteFlowPage);
const GatedVideoFlowHubPage = withOperatorGate(VideoFlowHubPage);
const GatedSugarDressPage = withOperatorGate(SugarDressPage);
const GatedLeoUiPage = withOperatorGate(LeoUiPage);
const DashboardPlayerGame = lazy(() =>
  import("./dashGame/DashboardPlayerGame").then((m) => ({
    default: m.DashboardPlayerGame,
  })),
);

function RedirectHome() {
  useEffect(() => {
    window.history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, []);
  return null;
}

function HomeEntry() {
  const [operator, setOperator] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchOperatorSession()
      .then((ok) => {
        if (!cancelled) setOperator(ok);
      })
      .catch(() => {
        if (!cancelled) setOperator(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Operators land on the catalog. Everyone else gets the public game hub.
  // `/game` still links Home here, and that must not open operator login.
  if (operator) return <GatedModelsPage />;
  if (operator === false) return <GamePage />;
  return (
    <main className="dashboard-root">
      <p className="game-hub-status">Loading…</p>
    </main>
  );
}

function HomePage() {
  const params = new URLSearchParams(
    typeof window === "undefined" ? "" : window.location.search,
  );
  const model = params.get("model")?.trim();
  if (model) {
    return (
      <Suspense fallback={null}>
        <DashboardPlayerGame />
      </Suspense>
    );
  }
  return <HomeEntry />;
}

function pickApp(pathname: string) {
  const path = normalizePath(pathname);
  if (path === "/dashboard/login") return DashboardLoginPage;
  // Freeplay LP + Forms step live in frontend-new
  // (e.g. https://localhost:5174/join?model=…&freeplay=1&card=…&inviteCode=…).
  if (path === "/dashboard/video-flow/designer") return GatedVideoFlowDesignerPage;
  if (path === "/dashboard/video-flow/run") return GatedVideoFlowRunPage;
  if (path === "/dashboard/video-flow/lite") return GatedVideoFlowLitePage;
  if (path === "/dashboard/video-flow/dress" || path === "/dress") return GatedSugarDressPage;
  if (path === "/dashboard/picture-flow" || path === "/picture-flow") return GatedPictureFlowPage;
  if (path === "/dashboard/models") return GatedModelsPage;
  if (path === "/dashboard/packs") return GatedPacksPage;
  if (path === "/dashboard/themes") return GatedThemesPage;
  if (path === "/dashboard/sessions" || path === "/dashboard/seasons") return GatedSessionsPage;
  if (path === "/dashboard/ai-models") return GatedAiModelsPage;
  if (path === "/dashboard/users") return GatedUsersPage;
  if (path === "/symbols" || path === "/dashboard/symbols") return GatedSymbolsPage;
  if (path === "/dashboard/video-flow" || path === "/video-flow") return GatedVideoFlowHubPage;
  if (path === "/dashboard") return RedirectHome;
  if (path === "/photo-scratch") return PhotoScratchTest;
  if (path === "/video-transition") return VideoTransitionPlaygroundRoute;
  if (path === "/leo-ui" || path === "/backend-leo-ui") return GatedLeoUiPage;
  if (path === "/game") return GamePage;
  return HomePage;
}

function readLocation() {
  return {
    path: window.location.pathname,
    search: window.location.search,
  };
}

function App() {
  const [location, setLocation] = useState(readLocation);

  useEffect(() => {
    const sync = () => setLocation(readLocation());
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a");
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("http")) {
        return;
      }
      const url = new URL(href, window.location.origin);
      if (url.origin !== window.location.origin) return;
      event.preventDefault();
      const next = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next !== current) {
        window.history.pushState(null, "", next);
      }
      setLocation({ path: url.pathname, search: url.search });
      window.scrollTo(0, 0);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  const Page = pickApp(location.path);
  const path = normalizePath(location.path);
  const bare =
    path === "/dashboard/video-flow/dress" ||
    path === "/dress" ||
    path === "/leo-ui" ||
    path === "/backend-leo-ui";
  const page = <Page key={`${path}${location.search}`} />;
  if (bare) return page;
  return (
    <Theme accentColor="red" grayColor="sand" radius="medium">
      {page}
    </Theme>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
