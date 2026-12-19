"""Photo sets: photo-scratch cards no longer belong to a motion card.

Revision ID: 0038_photo_sets
Revises: 0037_season_invite_roster
Create Date: 2026-12-16

A photo set is a model's group of photo-scratch slots. Existing published
photos move to a set with the same id as their old motion card, so published
ids (`<set>_slot_NN`) and player ownership rows stay valid. Workshop files are
moved from public/cards/<id>/photo-scratch/ to public/photo-scratch/<id>/ by
the API on startup (`ensure_photo_scratch_bootstrapped`).
"""

from alembic import op

revision = "0038_photo_sets"
down_revision = "0037_season_invite_roster"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        CREATE TABLE photo_sets (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            model_id TEXT REFERENCES models(id) ON DELETE CASCADE,
            theme_id TEXT REFERENCES themes(id) ON DELETE SET NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX photo_sets_model_sort_idx ON photo_sets (model_id, sort_order);

        INSERT INTO photo_sets (id, label, model_id, theme_id, sort_order)
        SELECT
            photo.card_id,
            COALESCE(MAX(motion.label), photo.card_id),
            COALESCE(MAX(motion.model_id), MAX(photo.model_id)),
            COALESCE(MAX(motion.theme_id), MAX(photo.theme_id)),
            COALESCE(MAX(motion.sort_order), 0)
        FROM photo_scratch_cards AS photo
        LEFT JOIN cards AS motion ON motion.id = photo.card_id
        GROUP BY photo.card_id;

        ALTER TABLE photo_scratch_cards
            DROP CONSTRAINT IF EXISTS photo_scratch_cards_card_id_fkey;
        ALTER TABLE photo_scratch_cards RENAME COLUMN card_id TO set_id;
        ALTER INDEX photo_scratch_cards_card_slot_uq RENAME TO photo_scratch_cards_set_slot_uq;
        ALTER INDEX photo_scratch_cards_card_idx RENAME TO photo_scratch_cards_set_idx;
        ALTER TABLE photo_scratch_cards
            ADD CONSTRAINT photo_scratch_cards_set_id_fkey
            FOREIGN KEY (set_id) REFERENCES photo_sets(id) ON DELETE CASCADE;
        """
    )


def downgrade() -> None:
    op.execute(
        """
        ALTER TABLE photo_scratch_cards
            DROP CONSTRAINT IF EXISTS photo_scratch_cards_set_id_fkey;
        INSERT INTO cards (
            id, label, model_id, theme_id, sort_order, photos, status,
            price, tier, replay_price, max_win, created_at, updated_at
        )
        SELECT
            ps.id,
            ps.label,
            ps.model_id,
            ps.theme_id,
            ps.sort_order,
            '[]'::jsonb,
            'unpublished',
            0,
            'standard',
            0,
            0,
            ps.created_at,
            ps.updated_at
        FROM photo_sets AS ps
        WHERE NOT EXISTS (SELECT 1 FROM cards WHERE cards.id = ps.id);
        ALTER INDEX photo_scratch_cards_set_idx RENAME TO photo_scratch_cards_card_idx;
        ALTER INDEX photo_scratch_cards_set_slot_uq RENAME TO photo_scratch_cards_card_slot_uq;
        ALTER TABLE photo_scratch_cards RENAME COLUMN set_id TO card_id;
        ALTER TABLE photo_scratch_cards
            ADD CONSTRAINT photo_scratch_cards_card_id_fkey
            FOREIGN KEY (card_id) REFERENCES cards(id) ON DELETE CASCADE;
        DROP TABLE IF EXISTS photo_sets;
        """
    )
