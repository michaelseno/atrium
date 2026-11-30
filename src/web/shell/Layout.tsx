import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { NARROW, useMediaQuery } from "../useMediaQuery";
import { GlobalBanners } from "./Banners";
import { Sidebar, TopBar } from "./Sidebar";

const VariantCtx = createContext<(v: "default" | "guided") => void>(() => {});

/** Home's guided layout uses wider padding and a narrower max-width (spec §6.1). */
export function useGuidedMain(guided: boolean): void {
  const set = useContext(VariantCtx);
  useEffect(() => {
    set(guided ? "guided" : "default");
    return () => set("default");
  }, [guided, set]);
}

export function AppLayout({ children }: { children: ReactNode }) {
  const narrow = useMediaQuery(NARROW);
  const [variant, setVariant] = useState<"default" | "guided">("default");
  return (
    <VariantCtx.Provider value={setVariant}>
      <a href="#main" className="skip-link">Skip to content</a>
      <div className={narrow ? "app narrow" : "app"}>
        {narrow ? <TopBar /> : <Sidebar />}
        <main id="main" tabIndex={-1} className="main">
          <div className={variant === "guided" ? "main-inner guided" : "main-inner"}>
            <GlobalBanners />
            {children}
          </div>
        </main>
      </div>
    </VariantCtx.Provider>
  );
}
