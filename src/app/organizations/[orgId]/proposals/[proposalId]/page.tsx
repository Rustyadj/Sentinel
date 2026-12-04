import { ProposalSurface } from "@/components/organizations/ProposalSurface";

export default async function ProposalPage({ params }: { params: Promise<{ orgId: string; proposalId: string }> }) {
  const { orgId, proposalId } = await params;
  return <ProposalSurface orgId={orgId} proposalId={proposalId} />;
}
