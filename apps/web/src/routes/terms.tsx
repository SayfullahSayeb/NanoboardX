import { createFileRoute } from "@tanstack/react-router";
import { TermsPage } from "@/components/landing/legal-pages";
import { pageMeta } from "@/lib/seo";

export const Route = createFileRoute("/terms")({
  component: TermsPage,
  head: () => {
    return pageMeta(
      "Terms of Service — NanoboardX",
      "Terms for using NanoboardX.",
    );
  },
});
