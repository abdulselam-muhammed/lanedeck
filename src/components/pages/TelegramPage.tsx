"use client";
// /p/<project>/telegram — this project's own Telegram bot, under the sidebar's Communication section. The editor itself is the
// shared TelegramSection (also the source of the sidebar dot); this page only adds the header and loads the CSRF token it needs.
import React, { useEffect, useState } from "react";
import { PageHeader } from "@/components/inbox/bits";
import TelegramSection from "@/components/pages/TelegramSection";
import { useProject, useT } from "@/context/ConfigContext";
import { api } from "@/lib/settings";

export default function TelegramPage() {
  const t = useT();
  const { id, projects } = useProject();
  const name = projects.find((p) => p.id === id)?.name ?? id;
  const [csrf, setCsrf] = useState("");
  useEffect(() => { api.load().then((r) => setCsrf(r.csrf)).catch(() => {}); }, []);
  return (
    <div className="mx-auto grid max-w-3xl gap-3">
      <PageHeader crumbs={[{ label: name }, { label: t("layout.section.communication") }]} title={t("telegram.title")} desc={t("telegram.pageDesc")} />
      <TelegramSection key={id} project={id} csrf={csrf} />
    </div>
  );
}
