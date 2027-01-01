import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import "@/index.css";
import { db } from "@/lib/db/db";
import { applyThemeClass, useThemeStore } from "@/store/theme";
import { applyLocale, getResolvedLocale, useLocaleStore } from "@/store/locale";
import { initI18n, i18n } from "@/lib/i18n/index";
import { I18nProvider } from "@/lib/i18n/provider";
import { Toaster } from "@/components/ui/toast";
import { LockScreen } from "@/components/screen-lock/lock-screen";
import { SCREEN_LOCK_STORAGE_KEY } from "@/lib/screen-lock";
import { PRIVACY_STORAGE_KEY, resolveStoredPrivacy } from "@/lib/privacy-mode";
import { usePrivacyStore } from "@/store/privacy";
import { useScreenLockStore } from "@/store/screen-lock";
import { routeTree } from "./routeTree.gen";

// TanStack Router strips this basepath from location.pathname and prepends it
// to every Link/navigate target. Derived from Vite's base ("/" on Cloudflare
// Pages, or e.g. "/NanoboardX" if a subpath base is configured later).
const basepath = import.meta.env.BASE_URL.replace(/\/$/, "") || "/";

const router = createRouter({
  routeTree,
  basepath,
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

registerSW({ immediate: true });

// Excalidraw loads its fonts from `${EXCALIDRAW_ASSET_PATH}fonts/...`; point it
// at our own copy (see copy-excalidraw-fonts in vite.config.ts) so fonts are
// same-origin and cached for offline use instead of fetched from esm.sh.
(window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH =
  import.meta.env.BASE_URL + "excalidraw/";

// The inline pre-paint script in index.html applies the persisted theme before
// first paint; keep the root class in sync for hydration and runtime flips.
useThemeStore.subscribe((state) =>
  applyThemeClass(state.theme, state.systemDark),
);

// Follow OS color-scheme changes live while the preference is `system`.
if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
  colorScheme.addEventListener?.("change", (event) => {
    useThemeStore.getState().setSystemDark(event.matches);
  });
}

// Same for the locale: keep the resolved language and document.lang in sync
// with the persisted preference for the app's whole lifetime.
useLocaleStore.subscribe((state) => applyLocale(state.locale));

// Keep privacy mode and screen-lock settings in sync across tabs.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === PRIVACY_STORAGE_KEY) {
      usePrivacyStore
        .getState()
        .setHidden(resolveStoredPrivacy(event.newValue));
      void router.invalidate();
    }
    if (event.key === SCREEN_LOCK_STORAGE_KEY || event.key === null) {
      useScreenLockStore.getState().syncFromStorage();
    }
  });
}

i18n.on("languageChanged", () => {
  void router.invalidate();
});

// Dev-only escape hatch: wipe and reseed the demo content from the console
// with `await resetNanoboardXToSeed()`. The populate seeding fires only on
// database creation, so this is how an existing dev database gets the demo
// content back. Never present in production builds.
if (import.meta.env.DEV) {
  const devWindow = window as unknown as Record<string, unknown>;
  devWindow.resetNanoboardXToSeed = () =>
    import("@/lib/db/seed").then((m) => m.resetToSeed(db));
}

function App() {
  const locked = useScreenLockStore((state) => state.locked);

  // A locked tab paints only the lock screen: the workspace (and its local
  // data) is not mounted until the PIN is entered.
  if (locked) {
    return <LockScreen />;
  }

  return (
    <Toaster>
      <RouterProvider router={router} />
    </Toaster>
  );
}

function renderApp() {
  const rootElement = document.getElementById("app") as HTMLElement;
  if (!rootElement.innerHTML) {
    const root = createRoot(rootElement);
    root.render(
      <StrictMode>
        <I18nProvider>
          <App />
        </I18nProvider>
      </StrictMode>,
    );
    // Loads the lazy sync runtime, which also starts daily automatic backups.
    setTimeout(() => void import("@/lib/sync/runtime").then((m) => m.startSyncRuntime()), 400);
  }
}

// Await initial translation resources before first render so there is no
// raw-key flash and no wrong-language UI; if loading fails the app renders
// anyway with i18next fallback behavior.
initI18n(getResolvedLocale(useLocaleStore.getState().locale))
  .catch(() => undefined)
  .finally(renderApp);
