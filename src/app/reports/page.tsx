import type { Metadata } from "next";

import { ReportsPage } from "@/components/reports/ReportsPage";
import { PRODUCT_NAME } from "@/lib/brand";

export const metadata: Metadata = { title: `Reports · ${PRODUCT_NAME}` };

/** The HTML and Markdown reports of every known project, grouped by project
    and opened in the artifact preview. */
export default function Reports() {
  return <ReportsPage />;
}
