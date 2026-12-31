const githubUrl = "https://github.com/SayfullahSayeb/Nanoboard-X";

export const siteConfig = {
  name: "Nanoboard X",
  wordmark: "nanoboard.fyi",
  tagline: "A minimalist, local-first space for your tasks.",
  title: "Nanoboard X — Local-First Kanban Board, Whiteboard & Notes",
  description:
    "Free, open-source local-first workspace: Kanban board, list, calendar, timeline, Excalidraw whiteboard, pages, and stickies stored in your browser.",
  ogImageAlt:
    "Nanoboard X — local-first Kanban board, timeline, whiteboard, pages, and sticky notes stored in your browser",
  siteUrl: import.meta.env.PUBLIC_SITE_URL || "https://nanoboard.fyi",
  appUrl: import.meta.env.PUBLIC_APP_URL || "https://app.nanoboard.fyi",
  githubUrl,
  githubIssuesUrl: `${githubUrl}/issues`,
  githubLicenseUrl: `${githubUrl}/blob/main/LICENSE`,
  navLinks: [
    { href: "/#features", label: "Features" },
    { href: "/#local-first", label: "Local-First" },
    { href: "/#faq", label: "FAQ" },
    { href: "/docs/", label: "Docs" },
  ],
} as const;
