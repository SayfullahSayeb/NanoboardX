import { Link } from "@tanstack/react-router";
import {
  Archive,
  ArrowRight,
  CalendarDays,
  ChartGantt,
  Check,
  Cloud,
  Columns3,
  Database,
  Download,
  FileText,
  House,
  Image as ImageIcon,
  Info,
  KeyRound,
  Languages,
  Laptop,
  List,
  ListChecks,
  LockKeyhole,
  Palette,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Sparkles,
  SplinePointer,
  StickyNote,
  Table2,
  Wifi,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackgroundLogo } from "@/components/common/logo";
import Github from "@/icons/brand/github";
import { GITHUB_URL, LandingShell } from "./landing-chrome";

type ViewKey =
  | "home"
  | "board"
  | "list"
  | "table"
  | "calendar"
  | "timeline"
  | "whiteboard"
  | "pages"
  | "stickies";

const VIEWS = [
  {
    key: "home",
    icon: House,
    image: "/showcase/home.png",
    titleKey: "features.items.home.title",
    descriptionKey: "features.items.home.description",
  },
  {
    key: "board",
    icon: Columns3,
    image: "/showcase/board.png",
    titleKey: "features.items.board.title",
    descriptionKey: "features.items.board.description",
  },
  {
    key: "list",
    icon: List,
    image: "/showcase/list.png",
    titleKey: "features.items.list.title",
    descriptionKey: "features.items.list.description",
  },
  {
    key: "table",
    icon: Table2,
    image: "/showcase/table.png",
    titleKey: "features.items.table.title",
    descriptionKey: "features.items.table.description",
  },
  {
    key: "calendar",
    icon: CalendarDays,
    image: "/showcase/calendar.png",
    titleKey: "features.items.calendar.title",
    descriptionKey: "features.items.calendar.description",
  },
  {
    key: "timeline",
    icon: ChartGantt,
    image: "/showcase/timeline.png",
    titleKey: "features.items.timeline.title",
    descriptionKey: "features.items.timeline.description",
  },
  {
    key: "whiteboard",
    icon: SplinePointer,
    image: "/showcase/whiteboard.png",
    titleKey: "features.items.whiteboard.title",
    descriptionKey: "features.items.whiteboard.description",
  },
  {
    key: "pages",
    icon: FileText,
    image: "/showcase/pages.png",
    titleKey: "features.items.pages.title",
    descriptionKey: "features.items.pages.description",
  },
  {
    key: "stickies",
    icon: StickyNote,
    image: "/showcase/stickies.png",
    titleKey: "features.items.stickies.title",
    descriptionKey: "features.items.stickies.description",
  },
] as const satisfies ReadonlyArray<{
  key: ViewKey;
  icon: LucideIcon;
  image: string;
  titleKey: string;
  descriptionKey: string;
}>;

type MorePreview = "tasks" | "search" | "themes" | "languages";

const MORE_ITEMS = [
  {
    icon: ListChecks,
    titleKey: "more.items.tasks.title",
    descriptionKey: "more.items.tasks.description",
    spanClass: "lp-span-3",
    preview: "tasks",
  },
  {
    icon: Search,
    titleKey: "more.items.search.title",
    descriptionKey: "more.items.search.description",
    spanClass: "lp-span-3",
    preview: "search",
  },
  {
    icon: Archive,
    titleKey: "more.items.archive.title",
    descriptionKey: "more.items.archive.description",
    spanClass: "lp-span-2",
    preview: undefined,
  },
  {
    icon: LockKeyhole,
    titleKey: "more.items.lock.title",
    descriptionKey: "more.items.lock.description",
    spanClass: "lp-span-2",
    preview: undefined,
  },
  {
    icon: ImageIcon,
    titleKey: "more.items.images.title",
    descriptionKey: "more.items.images.description",
    spanClass: "lp-span-2",
    preview: undefined,
  },
  {
    icon: Palette,
    titleKey: "more.items.themes.title",
    descriptionKey: "more.items.themes.description",
    spanClass: "lp-span-3",
    preview: "themes",
  },
  {
    icon: Languages,
    titleKey: "more.items.languages.title",
    descriptionKey: "more.items.languages.description",
    spanClass: "lp-span-3",
    preview: "languages",
  },
] as const satisfies ReadonlyArray<{
  icon: LucideIcon;
  titleKey: string;
  descriptionKey: string;
  spanClass: string;
  preview?: MorePreview;
}>;

const SYNC_ITEMS = [
  {
    icon: LockKeyhole,
    titleKey: "sync.items.encrypted.title",
    descriptionKey: "sync.items.encrypted.description",
  },
  {
    icon: QrCode,
    titleKey: "sync.items.pairing.title",
    descriptionKey: "sync.items.pairing.description",
  },
  {
    icon: KeyRound,
    titleKey: "sync.items.recovery.title",
    descriptionKey: "sync.items.recovery.description",
  },
  {
    icon: ShieldCheck,
    titleKey: "sync.items.conflicts.title",
    descriptionKey: "sync.items.conflicts.description",
  },
] as const satisfies ReadonlyArray<{
  icon: LucideIcon;
  titleKey: string;
  descriptionKey: string;
}>;

type DemoState = "offline" | "syncing" | "synced";

const PRIVACY_POINTS = [
  {
    icon: Download,
    titleKey: "privacy.points.backup.title",
    descriptionKey: "privacy.points.backup.description",
  },
  {
    icon: Github,
    titleKey: "privacy.points.openSource.title",
    descriptionKey: "privacy.points.openSource.description",
  },
] as const;

const FAQ_ITEMS = [
  {
    questionKey: "faq.items.storage.question",
    answerKey: "faq.items.storage.answer",
  },
  {
    questionKey: "faq.items.account.question",
    answerKey: "faq.items.account.answer",
  },
  {
    questionKey: "faq.items.offline.question",
    answerKey: "faq.items.offline.answer",
  },
  {
    questionKey: "faq.items.price.question",
    answerKey: "faq.items.price.answer",
  },
] as const;

function SectionIntro({
  eyebrow,
  title,
  description,
}: {
  eyebrow: string;
  title: string;
  description: string;
}) {
  return (
    <div className="lp-intro">
      <p className="lp-eyebrow">{eyebrow}</p>
      <h2 className="lp-h2">{title}</h2>
      <p className="lp-lead">{description}</p>
    </div>
  );
}

function BrowserFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="lp-browser">
      <div className="lp-browser-bar">
        <span aria-hidden="true" className="lp-browser-dot" />
        <span aria-hidden="true" className="lp-browser-dot" />
        <span aria-hidden="true" className="lp-browser-dot" />
        <span className="lp-browser-url">nanoboardx.pages.dev</span>
        <span aria-hidden="true" className="lp-browser-spacer" />
      </div>
      {children}
    </div>
  );
}

function MorePreviewVisual({ preview }: { preview: MorePreview }) {
  if (preview === "tasks") {
    return (
      <div aria-hidden="true" className="lp-tasks-preview">
        {[true, true, false].map((done, index) => (
          <div key={index} className="lp-task-row">
            <span
              className={done ? "lp-checkbox lp-checkbox-done" : "lp-checkbox"}
            >
              {done && <Check />}
            </span>
            <span
              className={
                done
                  ? "lp-task-line lp-task-line-done"
                  : "lp-task-line lp-task-line-todo"
              }
            />
            <span className="lp-task-pill" />
          </div>
        ))}
      </div>
    );
  }
  if (preview === "search") {
    return (
      <div aria-hidden="true" className="lp-search-preview">
        <div className="lp-search-mock">
          <Search />
          <span className="lp-search-line" />
        </div>
        <div className="lp-chip-row">
          <span className="lp-chip-sm lp-chip-sm-active" />
          <span className="lp-chip-sm" />
          <span className="lp-chip-sm lp-chip-sm-wide" />
        </div>
      </div>
    );
  }
  if (preview === "themes") {
    return (
      <div aria-hidden="true" className="lp-swatch-row">
        {[
          "lp-swatch-white",
          "lp-swatch-dark",
          "lp-swatch-paper",
          "lp-swatch-forest",
          "lp-swatch-rose",
          "lp-swatch-midnight",
        ].map((tone) => (
          <span key={tone} className={`lp-swatch ${tone}`} />
        ))}
      </div>
    );
  }
  return (
    <div aria-hidden="true" className="lp-lang-mock">
      <span className="lp-lang-active">EN</span>
      <span className="lp-lang-idle">FR</span>
    </div>
  );
}

export function LandingPage() {
  const { t } = useTranslation("landing");
  const [activeKey, setActiveKey] = useState<ViewKey>("board");
  const activeView = VIEWS.find((view) => view.key === activeKey) ?? VIEWS[0];
  const ActiveIcon = activeView.icon;
  const [demoState, setDemoState] = useState<DemoState>("offline");

  useEffect(() => {
    if (demoState !== "syncing") return undefined;
    const timer = window.setTimeout(() => setDemoState("synced"), 1600);
    return () => window.clearTimeout(timer);
  }, [demoState]);

  const toggleDemo = () => {
    setDemoState((state) => (state === "offline" ? "syncing" : "offline"));
  };
  const demoStatus =
    demoState === "offline"
      ? t("sync.demo.offline")
      : demoState === "syncing"
        ? t("sync.demo.syncing")
        : t("sync.demo.synced");
  const phoneStatus =
    demoState === "offline"
      ? t("sync.demo.phoneOffline")
      : demoState === "syncing"
        ? t("sync.demo.phoneSyncing")
        : t("sync.demo.phoneSynced");

  return (
    <LandingShell>
      <section className="lp-hero">
        <div aria-hidden="true" className="lp-grid-bg" />
        <div aria-hidden="true" className="lp-hero-bg" />
        <div aria-hidden="true" className="lp-orb lp-orb-1" />
        <div aria-hidden="true" className="lp-orb lp-orb-2" />

        <div className="lp-container lp-hero-inner">
          <span className="lp-badge">
            <span aria-hidden="true" className="lp-badge-dot" />
            {t("hero.badge")}
          </span>
          <h1 className="lp-hero-title">
            {t("hero.titleLead")}{" "}
            <span className="lp-hero-highlight">
              {t("hero.titleHighlight")}
            </span>
          </h1>
          <p className="lp-hero-desc">{t("hero.description")}</p>
          <div className="lp-hero-cta">
            <Link to="/app" className="lp-btn lp-btn-primary">
              {t("hero.openApp")}
              <ArrowRight aria-hidden="true" />
            </Link>
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              className="lp-btn lp-btn-outline"
            >
              <Github />
              {t("hero.source")}
            </a>
          </div>
          <ul className="lp-hero-points">
            {[
              t("hero.pointOffline"),
              t("hero.pointPrivate"),
              t("hero.pointFree"),
            ].map((point) => (
              <li key={point} className="lp-point">
                <Check aria-hidden="true" />
                {point}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section id="showcase" className="lp-section lp-section-muted lp-anchor">
        <div className="lp-container lp-section-pad">
          <SectionIntro
            eyebrow={t("showcase.eyebrow")}
            title={t("showcase.title")}
            description={t("showcase.description")}
          />

          <div className="lp-showcase-grid">
            <div>
              <div className="lp-showcase-main">
                <div aria-hidden="true" className="lp-frame-glow" />
                <BrowserFrame>
                  <img
                    key={activeView.key}
                    src={activeView.image}
                    alt={t("showcase.imageAlt", {
                      view: t(activeView.titleKey),
                    })}
                    width={1440}
                    height={900}
                  />
                </BrowserFrame>
              </div>
              <div className="lp-showcase-caption">
                <span className="lp-caption-icon">
                  <ActiveIcon aria-hidden="true" />
                </span>
                <div>
                  <h3 className="lp-caption-title">{t(activeView.titleKey)}</h3>
                  <p className="lp-caption-desc">
                    {t(activeView.descriptionKey)}
                  </p>
                </div>
              </div>
            </div>

            <div
              role="group"
              aria-label={t("showcase.groupLabel")}
              className="lp-view-list"
            >
              {VIEWS.map(({ key, icon: Icon, image, titleKey }) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={activeView.key === key}
                  onClick={() => setActiveKey(key)}
                  className="lp-view-btn"
                >
                  <span className="lp-view-thumb">
                    <img src={image} alt="" loading="lazy" decoding="async" />
                  </span>
                  <span className="lp-view-name">
                    <Icon aria-hidden="true" className="lp-view-icon" />
                    <span>{t(titleKey)}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section id="features" className="lp-section lp-anchor">
        <div className="lp-container lp-section-pad">
          <SectionIntro
            eyebrow={t("more.eyebrow")}
            title={t("more.title")}
            description={t("more.description")}
          />
          <div className="lp-bento">
            {MORE_ITEMS.map(
              ({
                icon: Icon,
                titleKey,
                descriptionKey,
                spanClass,
                preview,
              }) => (
                <article key={titleKey} className={`lp-card ${spanClass}`}>
                  <span className="lp-icon-tile">
                    <Icon aria-hidden="true" />
                  </span>
                  <h3 className="lp-card-title">{t(titleKey)}</h3>
                  <p className="lp-card-desc">{t(descriptionKey)}</p>
                  {preview && <MorePreviewVisual preview={preview} />}
                </article>
              ),
            )}
          </div>
        </div>
      </section>

      <section id="sync" className="lp-section lp-anchor">
        <div className="lp-container lp-section-pad">
          <div className="lp-sync-layout">
            <div className="lp-sync-copy">
              <div className="lp-sync-pills">
                <p className="lp-eyebrow">{t("sync.eyebrow")}</p>
                <span className="lp-sync-beta">{t("sync.badge")}</span>
              </div>
              <h2 className="lp-h2">{t("sync.title")}</h2>
              <p className="lp-lead">{t("sync.description")}</p>
              <p className="lp-sync-note">
                <Info aria-hidden="true" />
                {t("sync.note")}
              </p>
              <div className="lp-sync-actions">
                <Link to="/app" className="lp-btn lp-btn-primary">
                  {t("sync.cta")}
                  <ArrowRight aria-hidden="true" />
                </Link>
                <span className="lp-sync-where">{t("sync.where")}</span>
              </div>
            </div>

            <div
              className={`lp-demo lp-demo-${demoState}`}
              role="group"
              aria-label={t("sync.demo.stageLabel")}
            >
              <div className="lp-demo-bar">
                <span className="lp-demo-label">
                  <Sparkles aria-hidden="true" />
                  {t("sync.demo.label")}
                </span>
                <button
                  type="button"
                  className="lp-demo-toggle"
                  onClick={toggleDemo}
                >
                  {demoState === "offline" ? (
                    <Wifi aria-hidden="true" />
                  ) : (
                    <WifiOff aria-hidden="true" />
                  )}
                  {demoState === "offline"
                    ? t("sync.demo.goOnline")
                    : t("sync.demo.goOffline")}
                </button>
              </div>

              <div className="lp-demo-stage">
                <div aria-hidden="true" className="lp-demo-dots" />

                <div className="lp-device">
                  <div className="lp-phone">
                    <div className="lp-phone-screen">
                      <div className="lp-phone-statusbar">
                        <span>9:41</span>
                        <span className="lp-phone-bars">
                          <span />
                          <span />
                          <span />
                        </span>
                      </div>
                      <div className="lp-phone-appbar">
                        <span className="lp-phone-logo">
                          <BackgroundLogo />
                        </span>
                        <span className="lp-phone-brand">NanoboardX</span>
                      </div>
                      <div className="lp-phone-board">
                        {[0, 1].map((col) => (
                          <div key={col} className="lp-phone-col">
                            <span className="lp-phone-colhead" />
                            <div className="lp-phone-card">
                              <span className="lp-phone-line lp-phone-line-strong" />
                              <span className="lp-phone-line" />
                              <span className="lp-phone-tag" />
                            </div>
                            <div className="lp-phone-card">
                              <span className="lp-phone-line lp-phone-line-strong" />
                              <span className="lp-phone-line lp-phone-line-short" />
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className="lp-phone-pill">
                        {demoState === "offline" && (
                          <WifiOff aria-hidden="true" />
                        )}
                        {demoState === "syncing" && (
                          <RefreshCw aria-hidden="true" />
                        )}
                        {demoState === "synced" && <Check aria-hidden="true" />}
                        <span>{phoneStatus}</span>
                      </div>
                    </div>
                  </div>
                  <span className="lp-device-label">
                    <Smartphone aria-hidden="true" />
                    {t("sync.demo.phoneLabel")}
                  </span>
                </div>

                <div className="lp-demo-link">
                  <span className="lp-demo-cloud">
                    <Cloud aria-hidden="true" />
                  </span>
                  <span className="lp-demo-track" aria-hidden="true">
                    <span className="lp-demo-dot" />
                    <span className="lp-demo-dot" />
                    <span className="lp-demo-dot" />
                  </span>
                  <span className="lp-demo-link-label">
                    {t("sync.demo.driveLabel")}
                  </span>
                </div>

                <div className="lp-device">
                  <div className="lp-laptop">
                    <div className="lp-laptop-screen">
                      <div className="lp-laptop-bar">
                        <span />
                        <span />
                        <span />
                        <span />
                      </div>
                      <div className="lp-laptop-app">
                        <div className="lp-laptop-side">
                          <span />
                          <span />
                          <span />
                          <span />
                          <span />
                        </div>
                        <div className="lp-laptop-cols">
                          {[0, 1, 2].map((col) => (
                            <div key={col} className="lp-laptop-col">
                              <span className="lp-laptop-colhead" />
                              <span className="lp-laptop-card" />
                              <span className="lp-laptop-card" />
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                    <div className="lp-laptop-base" />
                  </div>
                  <span className="lp-device-label">
                    <Laptop aria-hidden="true" />
                    {t("sync.demo.laptopLabel")}
                  </span>
                </div>
              </div>

              <div className="lp-demo-foot">
                <p className="lp-demo-status" role="status" aria-live="polite">
                  {demoStatus}
                </p>
                <span className="lp-demo-changes">
                  {t("sync.demo.changes")}
                </span>
              </div>
            </div>
          </div>

          <div className="lp-sync-grid">
            {SYNC_ITEMS.map(({ icon: Icon, titleKey, descriptionKey }) => (
              <article key={titleKey} className="lp-card">
                <span className="lp-icon-tile">
                  <Icon aria-hidden="true" />
                </span>
                <h3 className="lp-card-title">{t(titleKey)}</h3>
                <p className="lp-card-desc">{t(descriptionKey)}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section id="privacy" className="lp-section lp-section-muted lp-anchor">
        <div className="lp-container lp-section-pad">
          <div className="lp-privacy-grid">
            <div className="lp-privacy-left">
              <SectionIntro
                eyebrow={t("privacy.eyebrow")}
                title={t("privacy.title")}
                description={t("privacy.description")}
              />
              <div className="lp-mock">
                <div className="lp-mock-head">
                  <span className="lp-mock-label">
                    <span className="lp-mock-icon">
                      <Database aria-hidden="true" />
                    </span>
                    {t("privacy.mockTitle")}
                  </span>
                  <span className="lp-mock-value">
                    {t("privacy.mockValue")}
                  </span>
                </div>
                <div className="lp-mock-bar">
                  <div className="lp-mock-bar-fill" />
                </div>
                <p className="lp-mock-note">{t("privacy.mockNote")}</p>
              </div>
            </div>
            <div className="lp-privacy-cards">
              {PRIVACY_POINTS.map(
                ({ icon: Icon, titleKey, descriptionKey }) => (
                  <article key={titleKey} className="lp-card lp-privacy-card">
                    <span className="lp-icon-tile">
                      <Icon aria-hidden="true" />
                    </span>
                    <h3 className="lp-card-title">{t(titleKey)}</h3>
                    <p className="lp-card-desc">{t(descriptionKey)}</p>
                  </article>
                ),
              )}
            </div>
          </div>
        </div>
      </section>

      <section id="faq" className="lp-section lp-anchor">
        <div className="lp-container lp-section-pad">
          <div className="lp-faq-grid">
            <SectionIntro
              eyebrow={t("faq.eyebrow")}
              title={t("faq.title")}
              description={t("faq.description")}
            />
            <div className="lp-faq-card">
              {FAQ_ITEMS.map(({ questionKey, answerKey }) => (
                <details
                  key={questionKey}
                  name="landing-faq"
                  className="lp-faq-item"
                >
                  <summary className="lp-faq-summary">
                    {t(questionKey)}
                    <span className="lp-faq-icon">
                      <Plus aria-hidden="true" />
                    </span>
                  </summary>
                  <p className="lp-faq-answer">{t(answerKey)}</p>
                </details>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="lp-section">
        <div className="lp-container lp-cta-wrap">
          <div className="lp-cta">
            <div aria-hidden="true" className="lp-cta-grid" />
            <div aria-hidden="true" className="lp-cta-glow" />
            <span className="lp-cta-badge">
              <BackgroundLogo />
              NanoboardX
            </span>
            <h2 className="lp-cta-title">{t("cta.title")}</h2>
            <p className="lp-cta-desc">{t("cta.description")}</p>
            <div className="lp-cta-actions">
              <Link to="/app" className="lp-cta-btn">
                {t("cta.button")}
                <ArrowRight aria-hidden="true" />
              </Link>
              <a
                href={GITHUB_URL}
                target="_blank"
                rel="noreferrer"
                className="lp-cta-ghost"
              >
                <Github />
                {t("hero.source")}
              </a>
            </div>
          </div>
        </div>
      </section>
    </LandingShell>
  );
}
