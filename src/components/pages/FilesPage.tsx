"use client";
// /files — the files map: the project's tracked folders and files as a star map with the links between its docs, full height
// (src/components/files/FilesMap.tsx). It used to be the "Project graph" view of the Git page; /git?view=map now comes here.
import React from "react";
import { PageHeader } from "@/components/inbox/bits";
import FilesMap from "@/components/files/FilesMap";
import { useProject, useT } from "@/context/ConfigContext";

export default function FilesPage() {
  const t = useT();
  const pid = useProject().id;
  return (
    <>
      <PageHeader title={t("fmap.title")} desc={t("fmap.desc")} />
      <div className="flex h-[calc(100dvh-184px)] min-h-[420px] flex-col">
        <FilesMap pid={pid} />
      </div>
    </>
  );
}
