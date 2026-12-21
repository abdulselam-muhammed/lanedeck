import TelegramPage from "@/components/pages/TelegramPage";
import { ts } from "../../../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export function generateMetadata() {
  return { title: ts("telegram.title") };
}

export default function Page() {
  return <TelegramPage />;
}
