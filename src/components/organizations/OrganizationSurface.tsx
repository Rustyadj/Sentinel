"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { AppShell } from "@/components/shell/AppShell";
import { Notice } from "@/components/people/ui";
import { cn } from "@/lib/utils";
import { BoardPanel } from "./BoardPanel";
import { ChartPanel } from "./ChartPanel";
import { PeoplePanel } from "./PeoplePanel";
import { RepresentativePanel } from "./RepresentativePanel";
import { useResource, when, type OrgDetail } from "./shared";

const TABS = [
  { id: "board", label: "Board" },
  { id: "chart", label: "Chart" },
  { id: "people", label: "People" },
  { id: "agent", label: "Your agent" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** One organization: its board, its chart, its people, and the member's private line to their own agent. */
export function OrganizationSurface({ orgId }: { orgId: string }) {
  const { data, error, reload } = useResource<OrgDetail>(`/api/organizations/${orgId}`);
  const [tab, setTab] = useState<Tab>("board");

  return (
    <AppShell title={data?.organization.name ?? "Organization"}>
      <div className="h-full overflow-y-auto">
        <div className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-8">
          <Link href="/organizations" className="mb-3 inline-flex items-center gap-1 text-[13px] text-(--muted-foreground) hover:text-(--foreground)">
            <ChevronLeft aria-hidden className="h-3.5 w-3.5" /> Organizations
          </Link>
          {error && !data ? <Notice>{error}</Notice> : null}
          {data ? (
            <>
              <header className="flex flex-wrap items-end justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="font-display text-[30px] font-semibold leading-tight tracking-tight">{data.organization.name}</h2>
                  {data.organization.description ? <p className="mt-1.5 max-w-[68ch] text-[14px] leading-relaxed text-(--muted-foreground)">{data.organization.description}</p> : null}
                </div>
                <p className="text-[13px] text-(--muted-foreground)">
                  {data.members.length} {data.members.length === 1 ? "member" : "members"}, {data.seats.length} seated on the board
                </p>
              </header>

              {data.organization.boardSuspendedAt ? (
                <div className="mt-5"><Notice tone="info">
                  The board is suspended{data.organization.boardSuspendedBy ? ` by ${data.organization.boardSuspendedBy}` : ""} since {when(data.organization.boardSuspendedAt)}. Nothing is deliberated or started until the owner resumes it.
                </Notice></div>
              ) : null}

              <div role="tablist" aria-label="Organization sections" className="mt-6 flex gap-1 border-b border-(--border)">
                {TABS.map((t) => (
                  <button
                    key={t.id} role="tab" type="button" aria-selected={tab === t.id} aria-controls={`panel-${t.id}`} id={`tab-${t.id}`}
                    onClick={() => setTab(t.id)}
                    className={cn(
                      "-mb-px border-b-2 px-3.5 py-2.5 text-[14px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)",
                      tab === t.id ? "border-(--primary) text-(--foreground)" : "border-transparent text-(--muted-foreground) hover:text-(--foreground)",
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="pt-6">
                {tab === "board" ? <BoardPanel org={data} reloadOrg={reload} /> : null}
                {tab === "chart" ? <ChartPanel orgId={orgId} /> : null}
                {tab === "people" ? <PeoplePanel org={data} reloadOrg={reload} /> : null}
                {tab === "agent" ? <RepresentativePanel org={data} /> : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </AppShell>
  );
}
