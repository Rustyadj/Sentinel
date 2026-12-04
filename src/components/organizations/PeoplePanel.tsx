"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Link2 } from "lucide-react";
import { CopyField, Field, Initial, Notice, PrimaryButton, QuietButton, fieldClass, formatDate } from "@/components/people/ui";
import { ROLE_COPY } from "@/lib/people/roles";
import { api, SectionTitle, useResource, type OrgDetail, type OrgRole } from "./shared";

interface Invitation { id: string; role: string; email: string | null; state: string; createdAt: string; expiresAt: string; invitedBy: string; acceptedBy: string | null }
interface OwnershipBoard { agents: Array<{ ref: string; name: string; owner: { id: string; name: string } | null }>; people: Array<{ id: string; name: string }> }

const INVITABLE: OrgRole[] = ["member", "operator", "admin"];

export function PeoplePanel({ org, reloadOrg }: { org: OrgDetail; reloadOrg: () => Promise<void> }) {
  const router = useRouter();
  const base = `/api/organizations/${org.organization.id}`;
  const invitations = useResource<{ invitations: Invitation[] }>(`${base}/invitations`);
  const ownership = useResource<OwnershipBoard>("/api/organizations/agent-ownership");
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function act(key: string, request: () => Promise<unknown>, after?: () => void) {
    setWorking(key); setError("");
    try { await request(); await reloadOrg(); after?.(); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setWorking(null); }
  }

  return (
    <div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_380px]">
      <div className="min-w-0 space-y-10">
        {error ? <Notice>{error}</Notice> : null}
        <section>
          <SectionTitle>Members</SectionTitle>
          <ul className="divide-y divide-(--border) border-y border-(--border)">
            {org.members.map((m) => {
              const isMe = m.userId === org.me.id;
              const seat = org.seats.find((s) => s.memberUserId === m.userId);
              return (
                <li key={m.userId} className="flex flex-wrap items-center gap-3 py-3">
                  <Initial name={m.name} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14.5px] font-semibold">{m.name ?? "Member"}{isMe ? <span className="font-normal text-(--muted-foreground)"> (you)</span> : null}</span>
                    <span className="block text-[12.5px] text-(--muted-foreground)">
                      {m.email ? `${m.email}, ` : ""}{seat ? `represented by ${seat.agentName}` : "no representative yet"}
                    </span>
                  </span>
                  {org.me.canManage && !isMe && m.role !== "owner" ? (
                    <>
                      <select
                        aria-label={`Role for ${m.name ?? "member"}`} className={`${fieldClass} h-9 w-auto`} value={m.role} disabled={working !== null}
                        onChange={(e) => void act(`role-${m.userId}`, () => api(`${base}/members/${m.userId}`, { method: "PATCH", json: { role: e.target.value } }))}
                      >
                        {INVITABLE.map((r) => <option key={r} value={r}>{ROLE_COPY[r].label}</option>)}
                      </select>
                      <QuietButton danger disabled={working !== null} onClick={() => void act(`remove-${m.userId}`, () => api(`${base}/members/${m.userId}`, { method: "DELETE" }))}>Remove</QuietButton>
                    </>
                  ) : (
                    <span className="text-[13px] text-(--muted-foreground)">{ROLE_COPY[m.role].label}</span>
                  )}
                  {isMe && m.role !== "owner" ? (
                    <QuietButton danger disabled={working !== null} onClick={() => void act("leave", () => api(`${base}/members/${m.userId}`, { method: "DELETE" }), () => router.push("/organizations"))}>Leave</QuietButton>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>

        <SharedAgents org={org} onChange={reloadOrg} />

        {ownership.data && ownership.data.agents.length ? (
          <section>
            <SectionTitle>Agents you configure</SectionTitle>
            <p className="-mt-1 mb-3 max-w-[64ch] text-[13px] leading-snug text-(--muted-foreground)">
              Say whose agent each one is. Only its owner can seat it on a board or offer it to a project, and only if they can run it. Changing the owner ends any seat the previous owner held with it.
            </p>
            <ul className="divide-y divide-(--border) border-y border-(--border)">
              {ownership.data.agents.map((a) => (
                <li key={a.ref} className="flex flex-wrap items-center gap-3 py-3">
                  <span className="min-w-0 flex-1 text-[14px] font-medium">{a.name}</span>
                  <select
                    aria-label={`Owner of ${a.name}`} className={`${fieldClass} h-9 w-auto min-w-[200px]`} value={a.owner?.id ?? ""} disabled={working !== null}
                    onChange={(e) => e.target.value && void act(`own-${a.ref}`, () => api("/api/organizations/agent-ownership", { method: "POST", json: { agentRef: a.ref, ownerUserId: e.target.value } }), () => void ownership.reload())}
                  >
                    <option value="">Nobody yet</option>
                    {ownership.data!.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      <aside className="space-y-6">
        {org.me.canManage ? <InvitePanel orgId={org.organization.id} onSent={invitations.reload} /> : null}
        <section>
          <SectionTitle>Invitations</SectionTitle>
          {invitations.data?.invitations.length ? (
            <ul className="space-y-2">
              {invitations.data.invitations.map((i) => (
                <li key={i.id} className="rounded-(--radius-md) border border-(--border) px-3 py-2 text-[13px]">
                  <span className="font-medium">{ROLE_COPY[i.role as OrgRole]?.label ?? i.role}</span>
                  <span className="text-(--muted-foreground)">{i.email ? ` for ${i.email}` : ", open link"}, {i.state === "accepted" ? `accepted by ${i.acceptedBy}` : i.state}, sent {formatDate(i.createdAt)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-[13px] text-(--muted-foreground)">No invitations{org.me.canManage ? " yet" : " you sent"}.</p>}
        </section>
      </aside>
    </div>
  );
}

function InvitePanel({ orgId, onSent }: { orgId: string; onSent: () => Promise<void> }) {
  const [role, setRole] = useState<OrgRole>("member");
  const [email, setEmail] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  async function invite(event: React.FormEvent) {
    event.preventDefault();
    setWorking(true); setError(""); setLink(null);
    try {
      const { url } = await api<{ url: string }>(`/api/organizations/${orgId}/invitations`, { method: "POST", json: { role, email: email || null } }, "The invitation could not be created.");
      setLink(url); setEmail("");
      await onSent();
    } catch (e) { setError(e instanceof Error ? e.message : "The invitation could not be created."); } finally { setWorking(false); }
  }

  return (
    <form onSubmit={invite} className="space-y-3 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
      <h3 className="font-display text-[17px] font-semibold tracking-tight">Invite someone</h3>
      <p className="text-[12.5px] leading-snug text-(--muted-foreground)">Joining gives them this organization only: its board, chart and projects they are added to.</p>
      <Field label="Role">
        <select className={fieldClass} value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
          {INVITABLE.map((r) => <option key={r} value={r}>{ROLE_COPY[r].label}</option>)}
        </select>
      </Field>
      <Field label="Email (optional)" hint="If set, only this address can accept.">
        <input type="email" className={fieldClass} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />
      </Field>
      {error ? <Notice>{error}</Notice> : null}
      {link ? <><CopyField value={link} label="Invitation link" icon={Link2} /><p className="text-[12px] text-(--muted-foreground)">This link is shown once. Send it yourself.</p></> : null}
      <PrimaryButton type="submit" disabled={working} className="w-full">{working ? "Creating…" : "Create invitation link"}</PrimaryButton>
    </form>
  );
}

function SharedAgents({ org, onChange }: { org: OrgDetail; onChange: () => Promise<void> }) {
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState("");
  const url = `/api/organizations/${org.organization.id}/agents`;
  if (!org.myAgents.length) return null;

  async function toggle(ref: string, share: boolean) {
    setWorking(ref); setError("");
    try {
      await api(share ? url : `${url}?agentRef=${encodeURIComponent(ref)}`, share ? { method: "POST", json: { agentRef: ref } } : { method: "DELETE" });
      await onChange();
    } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setWorking(null); }
  }

  return (
    <section>
      <SectionTitle>Your agents here</SectionTitle>
      <p className="-mt-1 mb-3 max-w-[64ch] text-[13px] leading-snug text-(--muted-foreground)">Showing an agent puts it on the chart. Nobody else can run it; it joins a project only if you offer it.</p>
      {error ? <Notice>{error}</Notice> : null}
      <ul className="flex flex-wrap gap-2">
        {org.myAgents.map((a) => (
          <li key={a.ref} className="flex items-center gap-2 rounded-full border border-(--border) py-1 pl-3 pr-1 text-[13px]">
            {a.name}{!a.runnable ? <span className="text-(--text-faint)"> (you cannot run it)</span> : null}
            <QuietButton className="h-7 px-2.5 text-[12px]" disabled={working === a.ref} aria-pressed={a.listed} onClick={() => void toggle(a.ref, !a.listed)}>
              {a.listed ? "Shown, hide" : "Show here"}
            </QuietButton>
          </li>
        ))}
      </ul>
    </section>
  );
}
