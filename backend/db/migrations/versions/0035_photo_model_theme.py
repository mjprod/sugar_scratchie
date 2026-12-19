"""Backfill photo_scratch_cards.model_id and theme_id from parent motion cards.

Revision ID: 0035_photo_model_theme
Revises: 0034_theme_bubbles
Create Date: 2026-12-04

Player APIs treat photo cards as siblings of motion cards under the same
model. Stamp missing model_id / theme_id from the parent cards row so
shelf, packs, and sale checks no longer need to join MotionCard.
"""

from alembic import op

revision = "0035_photo_model_theme"
down_revision = "0034_theme_bubbles"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        UPDATE photo_scratch_cards AS photo
        SET
            model_id = COALESCE(photo.model_id, motion.model_id),
            theme_id = COALESCE(photo.theme_id, motion.theme_id)
        FROM cards AS motion
        WHERE photo.card_id = motion.id
          AND (
              (photo.model_id IS NULL AND motion.model_id IS NOT NULL)
              OR (photo.theme_id IS NULL AND motion.theme_id IS NOT NULL)
          );
        """
    )


def downgrade() -> None:
    # Data-only backfill; nothing to reverse.
    pass
