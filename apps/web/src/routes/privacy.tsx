import { createFileRoute } from "@tanstack/react-router";
import { PrivacyPage } from "@/components/landing/legal-pages";
import { pageMeta } from "@/lib/seo";

export const Route = createFileRoute("/privacy")({
  component: PrivacyPage,
  head: () => {
    return pageMeta(
      "Privacy Policy — NanoboardX",
      "How NanoboardX stores and handles your data.",
    );
  },
});
