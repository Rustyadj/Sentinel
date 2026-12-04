-- Organizations, member-appointed AI board, and collaboration (docs/ORGANIZATIONS.md).
-- Additive only: new columns with defaults or nullable, and new tables.
-- Hand-trimmed from `prisma migrate diff`; unrelated pre-existing drift deliberately excluded.

-- AlterTable
ALTER TABLE "neural_departments" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'department';

-- AlterTable
ALTER TABLE "neural_organizations" ADD COLUMN     "boardSuspendedAt" TIMESTAMP(3),
ADD COLUMN     "boardSuspendedBy" TEXT,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'independent',
ADD COLUMN     "slug" TEXT;

-- Backfill: the deployment's original organization is its home organization.
-- Every organization created before this migration is that one (it was the
-- only kind there was), so the oldest row is marked; later ones stay independent.
UPDATE "neural_organizations" SET "kind" = 'home'
WHERE "id" = (SELECT "id" FROM "neural_organizations" ORDER BY "createdAt" ASC, "id" ASC LIMIT 1);

-- AlterTable
ALTER TABLE "org_charts" ADD COLUMN     "organizationId" TEXT;

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "boardProposalId" TEXT,
ADD COLUMN     "organizationId" TEXT;


-- CreateTable
CREATE TABLE "agent_ownerships" (
    "id" TEXT NOT NULL,
    "agentRef" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "assignedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_ownerships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_agents" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentRef" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'personal',
    "ownerUserId" TEXT,
    "addedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "activeKey" TEXT,

    CONSTRAINT "organization_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_seats" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberUserId" TEXT NOT NULL,
    "agentRef" TEXT NOT NULL,
    "appointedById" TEXT NOT NULL,
    "appointedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endedReason" TEXT,
    "mandate" TEXT NOT NULL DEFAULT '',
    "memberKey" TEXT,
    "agentKey" TEXT,

    CONSTRAINT "board_seats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_proposals" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "proposerUserId" TEXT NOT NULL,
    "requestType" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "requestedAssistance" TEXT NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "votingRule" JSONB NOT NULL DEFAULT '{}',
    "budget" JSONB NOT NULL DEFAULT '{}',
    "turnsUsed" INTEGER NOT NULL DEFAULT 0,
    "round" INTEGER NOT NULL DEFAULT 0,
    "clarifications" INTEGER NOT NULL DEFAULT 0,
    "recoveries" INTEGER NOT NULL DEFAULT 0,
    "executionId" TEXT NOT NULL,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pausedAt" TIMESTAMP(3),
    "pausedById" TEXT,
    "outcome" TEXT,
    "outcomeSummary" TEXT,
    "tally" JSONB,
    "decidedAt" TIMESTAMP(3),
    "error" TEXT,
    "projectId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "board_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_messages" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "proposalId" TEXT,
    "sequence" INTEGER NOT NULL,
    "authorType" TEXT NOT NULL,
    "seatId" TEXT,
    "agentRef" TEXT,
    "kind" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "meta" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'done',
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "board_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_research_tasks" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "seatId" TEXT NOT NULL,
    "focus" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "findings" TEXT,
    "sources" JSONB NOT NULL DEFAULT '[]',
    "unverified" BOOLEAN NOT NULL DEFAULT false,
    "requestedBy" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "board_research_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_ballots" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "seatId" TEXT NOT NULL,
    "memberUserId" TEXT NOT NULL,
    "agentRef" TEXT NOT NULL,
    "choice" TEXT NOT NULL,
    "rationale" TEXT NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "conflictOfInterest" BOOLEAN NOT NULL DEFAULT false,
    "conflictNote" TEXT,
    "counted" BOOLEAN NOT NULL DEFAULT true,
    "votingRound" INTEGER NOT NULL DEFAULT 1,
    "castAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersededAt" TIMESTAMP(3),
    "activeKey" TEXT,

    CONSTRAINT "board_ballots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_commitments" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "memberUserId" TEXT NOT NULL,
    "seatId" TEXT,
    "agentRef" TEXT,
    "description" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'offered',
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "board_commitments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "board_events" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "proposalId" TEXT,
    "actorType" TEXT NOT NULL,
    "actorUserId" TEXT,
    "seatId" TEXT,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "board_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "representative_messages" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberUserId" TEXT NOT NULL,
    "agentRef" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'done',
    "error" TEXT,
    "draft" JSONB,
    "draftStatus" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "representative_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_unit_members" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "memberType" TEXT NOT NULL,
    "memberRef" TEXT NOT NULL,
    "title" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_unit_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_relations" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fromEntity" TEXT NOT NULL,
    "toEntity" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_relations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_ownerships_agentRef_key" ON "agent_ownerships"("agentRef");

-- CreateIndex
CREATE INDEX "agent_ownerships_ownerUserId_idx" ON "agent_ownerships"("ownerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "organization_agents_activeKey_key" ON "organization_agents"("activeKey");

-- CreateIndex
CREATE INDEX "organization_agents_organizationId_idx" ON "organization_agents"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "board_seats_memberKey_key" ON "board_seats"("memberKey");

-- CreateIndex
CREATE UNIQUE INDEX "board_seats_agentKey_key" ON "board_seats"("agentKey");

-- CreateIndex
CREATE INDEX "board_seats_organizationId_endedAt_idx" ON "board_seats"("organizationId", "endedAt");

-- CreateIndex
CREATE INDEX "board_seats_memberUserId_idx" ON "board_seats"("memberUserId");

-- CreateIndex
CREATE INDEX "board_proposals_organizationId_status_idx" ON "board_proposals"("organizationId", "status");

-- CreateIndex
CREATE INDEX "board_proposals_proposerUserId_idx" ON "board_proposals"("proposerUserId");

-- CreateIndex
CREATE INDEX "board_messages_proposalId_sequence_idx" ON "board_messages"("proposalId", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "board_messages_organizationId_sequence_key" ON "board_messages"("organizationId", "sequence");

-- CreateIndex
CREATE INDEX "board_research_tasks_proposalId_status_idx" ON "board_research_tasks"("proposalId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "board_ballots_activeKey_key" ON "board_ballots"("activeKey");

-- CreateIndex
CREATE INDEX "board_ballots_proposalId_idx" ON "board_ballots"("proposalId");

-- CreateIndex
CREATE INDEX "board_commitments_proposalId_idx" ON "board_commitments"("proposalId");

-- CreateIndex
CREATE INDEX "board_commitments_memberUserId_idx" ON "board_commitments"("memberUserId");

-- CreateIndex
CREATE INDEX "board_events_organizationId_createdAt_idx" ON "board_events"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "board_events_proposalId_createdAt_idx" ON "board_events"("proposalId", "createdAt");

-- CreateIndex
CREATE INDEX "representative_messages_organizationId_memberUserId_created_idx" ON "representative_messages"("organizationId", "memberUserId", "createdAt");

-- CreateIndex
CREATE INDEX "organization_unit_members_organizationId_idx" ON "organization_unit_members"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "organization_unit_members_departmentId_memberType_memberRef_key" ON "organization_unit_members"("departmentId", "memberType", "memberRef");

-- CreateIndex
CREATE UNIQUE INDEX "organization_relations_organizationId_fromEntity_toEntity_k_key" ON "organization_relations"("organizationId", "fromEntity", "toEntity", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "neural_organizations_slug_key" ON "neural_organizations"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "org_charts_organizationId_key" ON "org_charts"("organizationId");

-- CreateIndex
CREATE INDEX "projects_organizationId_idx" ON "projects"("organizationId");

-- AddForeignKey
ALTER TABLE "organization_agents" ADD CONSTRAINT "organization_agents_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_seats" ADD CONSTRAINT "board_seats_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_proposals" ADD CONSTRAINT "board_proposals_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_messages" ADD CONSTRAINT "board_messages_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_messages" ADD CONSTRAINT "board_messages_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "board_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_messages" ADD CONSTRAINT "board_messages_seatId_fkey" FOREIGN KEY ("seatId") REFERENCES "board_seats"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_research_tasks" ADD CONSTRAINT "board_research_tasks_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "board_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_research_tasks" ADD CONSTRAINT "board_research_tasks_seatId_fkey" FOREIGN KEY ("seatId") REFERENCES "board_seats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_ballots" ADD CONSTRAINT "board_ballots_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "board_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_ballots" ADD CONSTRAINT "board_ballots_seatId_fkey" FOREIGN KEY ("seatId") REFERENCES "board_seats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_commitments" ADD CONSTRAINT "board_commitments_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "board_proposals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "board_events" ADD CONSTRAINT "board_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "representative_messages" ADD CONSTRAINT "representative_messages_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_unit_members" ADD CONSTRAINT "organization_unit_members_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_unit_members" ADD CONSTRAINT "organization_unit_members_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "neural_departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_relations" ADD CONSTRAINT "organization_relations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "neural_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RenameIndex


-- The deployment's original organization keeps its role: membership in it is
-- what grants the shared workspaces. Every organization created later is independent.
UPDATE "neural_organizations" SET "kind" = 'home'
WHERE "id" = (SELECT "id" FROM "neural_organizations" ORDER BY "createdAt" ASC LIMIT 1);
