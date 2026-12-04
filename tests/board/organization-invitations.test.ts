// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { acceptInvitation, createInvitation, InvitationError, listInvitations, revokeInvitation } from "@/lib/people/invitations";
import { ensureHomeOrganization, getOrgRole } from "@/lib/people/organization";
import { createOrganization, getMemberRole } from "@/lib/people/organizations";

// Joining an independent organization must grant exactly that: membership
// there, and nothing on the deployment's home team.

const tag = randomUUID().slice(0, 8);
const makeUser = (name: string, accessScope = "member") => db.user.create({ data: { email: `${name}-${tag}@orginv.test`, name, accessScope } });

let homeAdmin: Awaited<ReturnType<typeof makeUser>>;
let founder: Awaited<ReturnType<typeof makeUser>>;
let orgId: string;

async function refused(run: Promise<unknown>, status: number) {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(InvitationError);
  expect((error as InvitationError).status).toBe(status);
}

beforeAll(async () => {
  homeAdmin = await makeUser("home-admin");
  founder = await makeUser("founder");
  const home = await ensureHomeOrganization();
  expect(home.kind).toBe("home");
  await db.organizationMember.create({ data: { organizationId: home.id, userId: homeAdmin.id, role: "admin" } });
  orgId = (await createOrganization({ name: `Independent ${tag}` }, founder)).id;
});

describe("invitations to an independent organization", () => {
  it("admit a guest to that organization only, leaving home access untouched", async () => {
    const guest = await makeUser("guest", "guest");
    const { token } = await createInvitation({ scope: "organization", organizationId: orgId, role: "operator" }, founder.id);
    const result = await acceptInvitation(token, guest);
    expect(result.organizationId).toBe(orgId);
    expect(await getMemberRole(orgId, guest.id)).toBe("operator");
    expect(await getOrgRole(guest.id)).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: guest.id } })).accessScope).toBe("guest");
  });

  it("can be issued only by that organization's own admins", async () => {
    await refused(createInvitation({ scope: "organization", organizationId: orgId, role: "member" }, homeAdmin.id), 404);
    const member = await makeUser("plain-member");
    await db.organizationMember.create({ data: { organizationId: orgId, userId: member.id, role: "member" } });
    await refused(createInvitation({ scope: "organization", organizationId: orgId, role: "member" }, member.id), 403);
  });

  it("are listed and withdrawn within the organization, never by the home team's admins", async () => {
    const { invitation } = await createInvitation({ scope: "organization", organizationId: orgId, role: "member" }, founder.id);
    expect((await listInvitations(founder.id, orgId)).map((i) => i.id)).toContain(invitation.id);
    expect((await listInvitations(homeAdmin.id)).map((i) => i.id)).not.toContain(invitation.id);
    await refused(revokeInvitation(invitation.id, homeAdmin.id), 404);
    await revokeInvitation(invitation.id, founder.id);
  });

  it("still lets home-team invitations work as before", async () => {
    const person = await makeUser("home-joiner", "guest");
    const { token } = await createInvitation({ scope: "organization", role: "member" }, homeAdmin.id);
    await acceptInvitation(token, person);
    expect(await getOrgRole(person.id)).toBe("member");
    expect((await db.user.findUniqueOrThrow({ where: { id: person.id } })).accessScope).toBe("member");
  });
});
