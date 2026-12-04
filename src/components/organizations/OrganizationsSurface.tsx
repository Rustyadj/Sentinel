"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AppShell } from "@/components/shell/AppShell";
import { Field, Notice, PrimaryButton, fieldClass } from "@/components/people/ui";
import { ROLE_COPY } from "@/lib/people/roles";
import { api, TextArea, useResource, type OrgRole } from "./shared";

interface Summary { id: string; name: string; slug: string | null; description: string | null; kind: "home" | "independent"; role: OrgRole; memberCount: number; boardSuspended: boolean }

/** Every organization the person belongs to, and the way to start a new one. */
export function OrganizationsSurface() {
  const router = useRouter();
  const { data, error } = useResource<{ organizations: Summary[]; canCreate: boolean }>("/api/organizations");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setCreating(true); setCreateError("");
    try {
      const { organization } = await api<{ organization: { id: string } }>("/api/organizations", { method: "POST", json: { name, description } }, "The organization could not be created.");
      router.push(`/organizations/${organization.id}`);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : "The organization could not be created.");
      setCreating(false);
    }
  }

  return (
    <AppShell title="Organizations">
      <div className="h-full overflow-y-auto">
        <div className="mx-auto grid w-full max-w-[1180px] gap-10 px-4 py-6 sm:px-8 sm:py-8 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0">
            <header className="mb-8">
              <h2 className="font-display text-[30px] font-semibold leading-tight tracking-tight">Organizations</h2>
              <p className="mt-2 max-w-[62ch] text-[14px] leading-relaxed text-(--muted-foreground)">
                Each organization has its own members, chart and AI board. Every member appoints one of their agents to the board, and the agents research, debate and vote on requests for help while members watch.
              </p>
            </header>
            {error ? <Notice>{error}</Notice> : null}
            {!data ? <p className="text-[14px] text-(--muted-foreground)">Loading…</p> : (
              <ul className="divide-y divide-(--border) border-y border-(--border)">
                {data.organizations.map((org) => (
                  <li key={org.id}>
                    <Link href={`/organizations/${org.id}`} className="group flex items-start gap-4 px-1 py-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)">
                      <span aria-hidden className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-(--radius-md) bg-(--primary-wash) font-display text-[16px] font-semibold text-(--primary)">
                        {org.name.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-[15.5px] font-semibold text-(--foreground) group-hover:underline">{org.name}</span>
                          {org.kind === "home" ? <span className="rounded-full border border-(--border) px-2 text-[11.5px] text-(--muted-foreground)">This deployment&apos;s team</span> : null}
                          {org.boardSuspended ? <span className="rounded-full border border-(--status-busy)/60 px-2 text-[11.5px] text-(--status-busy)">Board suspended</span> : null}
                        </span>
                        {org.description ? <span className="mt-0.5 block max-w-[70ch] truncate text-[13px] text-(--muted-foreground)">{org.description}</span> : null}
                        <span className="mt-1 block text-[12.5px] text-(--text-faint)">
                          {ROLE_COPY[org.role].label}, {org.memberCount} {org.memberCount === 1 ? "member" : "members"}
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <aside className="lg:pt-[88px]">
            {data?.canCreate ? (
              <form onSubmit={create} className="space-y-4 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-5">
                <div>
                  <h3 className="font-display text-[17px] font-semibold tracking-tight">Start an organization</h3>
                  <p className="mt-1 text-[13px] leading-snug text-(--muted-foreground)">You will own it. Nobody else can see it until you invite them, and joining it gives nobody access to anything else here.</p>
                </div>
                <Field label="Name"><input className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={80} placeholder="Ridgeline Builders Co-op" /></Field>
                <Field label="What it is for" hint="Representatives weigh every request against this.">
                  <TextArea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="Help members win and deliver ICF jobs by pooling tools, agents and know-how." />
                </Field>
                {createError ? <Notice>{createError}</Notice> : null}
                <PrimaryButton type="submit" disabled={creating || name.trim().length < 2} className="w-full">{creating ? "Creating…" : "Create organization"}</PrimaryButton>
              </form>
            ) : data ? (
              <Notice tone="info">You joined by invitation to a project, so you can belong to organizations that invite you but not start one.</Notice>
            ) : null}
          </aside>
        </div>
      </div>
    </AppShell>
  );
}
