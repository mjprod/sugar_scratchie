"""Invite live influencers when a season is created.

Revision ID: 0036_season_influencer_invites
Revises: 0035_photo_model_theme
Create Date: 2026-12-08

Each live influencer gets one invite per season. Accepting assigns the next
queue position so the operator can make that influencer's season in order.
"""

from alembic import op

revision = "0036_season_influencer_invites"
down_revision = "0035_photo_model_theme"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE season_influencer_invites (
            id UUID PRIMARY KEY,
            season_id TEXT NOT NULL REFERENCES theme_sessions(id) ON DELETE CASCADE,
            pre_influencer_id UUID NOT NULL REFERENCES pre_influencers(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'invited',
            token_hash TEXT NOT NULL,
            queue_position INTEGER,
            email_sent_at TIMESTAMPTZ,
            invited_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            responded_at TIMESTAMPTZ,
            CONSTRAINT season_influencer_invites_status_chk
                CHECK (status IN ('invited', 'accepted', 'declined')),
            CONSTRAINT season_influencer_invites_queue_chk
                CHECK (
                    (status = 'accepted' AND queue_position IS NOT NULL)
                    OR (status <> 'accepted' AND queue_position IS NULL)
                ),
            CONSTRAINT season_influencer_invites_queue_pos_chk
                CHECK (queue_position IS NULL OR queue_position > 0),
            CONSTRAINT season_influencer_invites_season_person_uq
                UNIQUE (season_id, pre_influencer_id),
            CONSTRAINT season_influencer_invites_token_hash_uq UNIQUE (token_hash)
        );

        CREATE INDEX season_influencer_invites_season_idx
            ON season_influencer_invites (season_id);

        CREATE UNIQUE INDEX season_influencer_invites_queue_uq
            ON season_influencer_invites (season_id, queue_position)
            WHERE queue_position IS NOT NULL;
        """
    )


def downgrade() -> None:
    op.execute(
        """
        DROP INDEX IF EXISTS season_influencer_invites_queue_uq;
        DROP INDEX IF EXISTS season_influencer_invites_season_idx;
        DROP TABLE IF EXISTS season_influencer_invites;
        """
    )
