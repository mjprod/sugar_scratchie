"""Let a season roster include a catalog model and its own email.

Revision ID: 0037_season_invite_roster
Revises: 0036_season_influencer_invites
Create Date: 2026-12-08

Operators pick who is in a season. A row can point at a published model even
when that model has no onboarding record yet, and it stores the address used
for this season's invite.
"""

from alembic import op

revision = "0037_season_invite_roster"
down_revision = "0036_season_influencer_invites"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        ALTER TABLE season_influencer_invites
            ADD COLUMN model_id TEXT REFERENCES models(id) ON DELETE CASCADE,
            ADD COLUMN email TEXT;

        ALTER TABLE season_influencer_invites
            ALTER COLUMN pre_influencer_id DROP NOT NULL;

        UPDATE season_influencer_invites AS invite
        SET model_id = person.model_id,
            email = person.email
        FROM pre_influencers AS person
        WHERE person.id = invite.pre_influencer_id
          AND invite.model_id IS NULL;

        ALTER TABLE season_influencer_invites
            ADD CONSTRAINT season_influencer_invites_target_chk
            CHECK (model_id IS NOT NULL OR pre_influencer_id IS NOT NULL);

        CREATE UNIQUE INDEX season_influencer_invites_model_uq
            ON season_influencer_invites (season_id, model_id)
            WHERE model_id IS NOT NULL;
        """
    )


def downgrade() -> None:
    op.execute(
        """
        DROP INDEX IF EXISTS season_influencer_invites_model_uq;
        ALTER TABLE season_influencer_invites
            DROP CONSTRAINT IF EXISTS season_influencer_invites_target_chk;
        DELETE FROM season_influencer_invites WHERE pre_influencer_id IS NULL;
        ALTER TABLE season_influencer_invites
            ALTER COLUMN pre_influencer_id SET NOT NULL;
        ALTER TABLE season_influencer_invites
            DROP COLUMN IF EXISTS email,
            DROP COLUMN IF EXISTS model_id;
        """
    )
