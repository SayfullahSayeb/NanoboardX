import { Link, useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BackgroundLogo } from "@/components/common/logo";
import { ThemeSwitch } from "@/components/theme-switch";
import "./landing.css";

export const GITHUB_URL = "https://github.com/SayfullahSayeb/NanoboardX";

function LandingHeader() {
  const { t } = useTranslation("landing");
  const { pathname } = useLocation();
  const sectionHref = (id: string) => (pathname === "/" ? `#${id}` : `/#${id}`);

  return (
    <header className="lp-header">
      <div className="lp-container lp-header-inner">
        <Link to="/" className="lp-brand">
          <BackgroundLogo />
          NanoboardX
        </Link>

        <nav aria-label={t("nav.label")} className="lp-nav">
          <a href={sectionHref("showcase")} className="lp-nav-link">
            {t("nav.views")}
          </a>
          <a href={sectionHref("features")} className="lp-nav-link">
            {t("nav.features")}
          </a>
          <a href={sectionHref("sync")} className="lp-nav-sync">
            {t("nav.sync")}
            <span className="lp-nav-beta">{t("sync.badge")}</span>
          </a>
          <a href={sectionHref("privacy")} className="lp-nav-link">
            {t("nav.privacy")}
          </a>
          <a href={sectionHref("faq")} className="lp-nav-link">
            {t("nav.faq")}
          </a>
        </nav>

        <div className="lp-header-actions">
          <ThemeSwitch />
          <Link to="/app" className="lp-btn lp-btn-sm">
            {t("nav.openApp")}
          </Link>
        </div>
      </div>
    </header>
  );
}

function LandingFooter() {
  const { t } = useTranslation("landing");

  return (
    <footer className="lp-footer">
      <div className="lp-container lp-footer-inner">
        <div className="lp-footer-brand">
          <BackgroundLogo />
          <div className="lp-footer-name">
            <span className="lp-footer-title">NanoboardX</span>
            <span className="lp-footer-meta">
              {t("footer.copyright")} · {t("footer.license")}
            </span>
          </div>
        </div>
        <nav aria-label={t("footer.label")} className="lp-footer-nav">
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            {t("footer.github")}
          </a>
          <Link to="/privacy">{t("footer.privacy")}</Link>
          <Link to="/terms">{t("footer.terms")}</Link>
        </nav>
      </div>
    </footer>
  );
}

export function LandingShell({ children }: { children: ReactNode }) {
  return (
    <div className="lp-page">
      <LandingHeader />
      <main>{children}</main>
      <LandingFooter />
    </div>
  );
}
