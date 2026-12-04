import { OrganizationSurface } from "@/components/organizations/OrganizationSurface";

export default async function OrganizationPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  return <OrganizationSurface orgId={orgId} />;
}
