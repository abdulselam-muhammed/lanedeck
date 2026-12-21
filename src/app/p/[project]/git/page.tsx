import GitPage from "@/components/pages/GitPage";
import { ts } from "../../../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export function generateMetadata() {
  return { title: ts("git.title") };
}

export default function Page() {
  return <GitPage />;
}
